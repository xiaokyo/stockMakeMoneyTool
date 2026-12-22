//! 行情数据层唯一实现：桌面端通过 Tauri `api_get` 直接调用；
//! 浏览器版用 `market-core` sidecar 暴露同一套 `/api/intraday`、`/api/dates`、`/api/kline`、`/api/indices`。

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const EM_TRENDS_FIELDS: &str = "fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0";
const EM_KLINE_FIELDS: &str =
    "fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61";

const ERR_TIMEOUT: &str = "行情服务连接超时，请稍后重试";
const ERR_PARSE: &str = "行情数据解析失败";
const ERR_NOT_FOUND: &str = "未找到该股票，请检查代码";

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
pub struct ParsedStock {
    pub code: String,
    pub market: &'static str,
    pub symbol: String,
    pub secid: String,
}

// ---------- 股票代码与涨跌停 ----------

pub fn parse_stock_code(input: &str) -> Option<ParsedStock> {
    let raw: String = input
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let mut rest = raw.as_str();

    // 可选前缀：sh / sz / bj，可跟 "." 或 ":"
    let mut prefix: Option<&str> = None;
    for ex in ["sh", "sz", "bj"] {
        if let Some(after) = rest.strip_prefix(ex) {
            let after = after
                .strip_prefix('.')
                .or_else(|| after.strip_prefix(':'))
                .unwrap_or(after);
            prefix = Some(ex);
            rest = after;
            break;
        }
    }

    // 剩余部分：6 位数字，可选 ".sh/.sz/.bj" 后缀（与前端/服务端正则一致，后缀只接受点号）
    let (digits, suffix) = match rest.len() {
        6 => (rest, None),
        9 => {
            let (a, b) = rest.split_at(6);
            let ex = b.strip_prefix('.')?;
            if ex != "sh" && ex != "sz" && ex != "bj" {
                return None;
            }
            (a, Some(ex))
        }
        _ => return None,
    };
    if !is_digits(digits.as_bytes()) {
        return None;
    }
    if let (Some(a), Some(b)) = (prefix, suffix) {
        if a != b {
            return None;
        }
    }

    let code = digits.to_string();
    let market: &'static str = match prefix.or(suffix) {
        Some("sh") => "sh",
        Some("sz") => "sz",
        Some("bj") => "bj",
        Some(_) => return None,
        None => {
            if code.starts_with("92") {
                "bj"
            } else if code.starts_with(['6', '5', '9']) {
                "sh"
            } else if code.starts_with(['4', '8']) {
                "bj"
            } else if code.starts_with(['0', '1', '2', '3']) {
                "sz"
            } else {
                return None;
            }
        }
    };
    Some(ParsedStock {
        symbol: format!("{market}{code}"),
        // 上交所 secid 前缀为 1，深交所与北交所为 0
        secid: format!("{}.{code}", if market == "sh" { "1" } else { "0" }),
        code,
        market,
    })
}

/// 各板块涨跌幅上限（百分比）：主板 10%（ST 5%）、创业板 / 科创板 20%、北交所 30%、
/// 基金 10%、可转债 20%、指数无涨跌停（None）。当日实际涨跌停价以行情接口为准，此处用于历史回退。
pub fn get_limit_pct(parsed: &ParsedStock, name: &str) -> Option<i64> {
    let code = parsed.code.as_str();
    let st = name.to_lowercase().contains("st");
    let pct = match parsed.market {
        "sh" => {
            if code.starts_with("688") || code.starts_with("689") {
                20
            } else if code.starts_with("60") {
                if st {
                    5
                } else {
                    10
                }
            } else if code.starts_with("000") {
                return None;
            } else if code.starts_with('5') {
                10
            } else if code.starts_with("11") {
                20
            } else {
                10
            }
        }
        "sz" => {
            if code.starts_with("30") {
                20
            } else if is_sz_main_board(code) {
                if st {
                    5
                } else {
                    10
                }
            } else if code.starts_with("399") {
                return None;
            } else if code.starts_with("15") || code.starts_with("16") || code.starts_with("18") {
                10
            } else if code.starts_with("12") {
                20
            } else {
                10
            }
        }
        "bj" => {
            if code.starts_with("899") {
                return None;
            }
            30
        }
        _ => 10,
    };
    Some(pct)
}

fn is_sz_main_board(code: &str) -> bool {
    matches!(code.as_bytes().get(2), Some(b'0'..=b'4')) && code.starts_with("00")
}

pub fn price_limits_from_pct(pre_close: f64, decimals: u32, pct: Option<i64>) -> Value {
    let Some(pct) = pct else {
        return Value::Null;
    };
    if !(pre_close > 0.0) {
        return Value::Null;
    }
    let scale = 10f64.powi(decimals as i32);
    let upper = (pre_close * (1.0 + pct as f64 / 100.0) * scale).round() / scale;
    let lower = (pre_close * (1.0 - pct as f64 / 100.0) * scale).round() / scale;
    json!({ "upper": upper, "lower": lower, "pct": pct })
}

// ---------- 交易阶段（北京时间，UTC+8 无夏令时） ----------

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 返回 (北京时间日期 YYYY-MM-DD, 星期几 0=周日..6=周六, 当日分钟数)。
fn beijing_clock(unix_secs: i64) -> (String, i64, i64) {
    let secs = unix_secs + 8 * 3600;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // Howard Hinnant 的 civil_from_days 算法
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    let weekday = (days + 4).rem_euclid(7); // 1970-01-01 为周四
    (format!("{y:04}-{m:02}-{d:02}"), weekday, sod / 60)
}

/// 按北京时间判断当前交易阶段；非交易日或数据非今日时归为休市。
pub fn get_market_phase(unix_secs: i64, data_date: &str) -> (&'static str, &'static str) {
    let (today, weekday, minutes) = beijing_clock(unix_secs);
    if weekday == 0 || weekday == 6 {
        return ("closed", "休市");
    }
    if minutes < 9 * 60 + 15 {
        return ("pre", "未开盘");
    }
    if minutes < 9 * 60 + 30 {
        return ("auction", "集合竞价");
    }
    if !data_date.is_empty() && data_date != today {
        return ("closed", "休市");
    }
    if minutes <= 11 * 60 + 30 {
        return ("trading", "交易中");
    }
    if minutes < 13 * 60 {
        return ("break", "午间休市");
    }
    if minutes <= 15 * 60 {
        return ("trading", "交易中");
    }
    ("closed", "已收盘")
}

// ---------- 数值 / 字符串工具 ----------

fn parse_num_str(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

fn num(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => parse_num_str(s),
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(_) => f64::NAN,
    }
}

fn field_num(v: &Value, key: &str) -> f64 {
    num(v.get(key))
}

fn field_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn fnum(fields: &[&str], index: usize) -> f64 {
    fields.get(index).map(|s| parse_num_str(s)).unwrap_or(f64::NAN)
}

fn normalize_decimal(value: f64, fallback: u32) -> u32 {
    if value.is_finite() && value.fract() == 0.0 && (0.0..=3.0).contains(&value) {
        value as u32
    } else {
        fallback
    }
}

fn first_name(candidates: &[Option<&str>], fallback: &str) -> String {
    for c in candidates.iter().flatten() {
        if !c.is_empty() {
            return (*c).to_string();
        }
    }
    fallback.to_string()
}

fn is_digits(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| b.is_ascii_digit())
}

fn valid_hhmm(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5 && b[2] == b':' && is_digits(&b[0..2]) && is_digits(&b[3..5])
}

fn valid_ymd(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && is_digits(&b[0..4])
        && is_digits(&b[5..7])
        && is_digits(&b[8..10])
}

fn valid_time16(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 16
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b' '
        && b[13] == b':'
        && is_digits(&b[0..4])
        && is_digits(&b[5..7])
        && is_digits(&b[8..10])
        && is_digits(&b[11..13])
        && is_digits(&b[14..16])
}

/// 等价于 JS 的 slice(start, end)（按字符而非字节，避免非 ASCII 数据越界）。
fn slice_chars(s: &str, start: usize, end: usize) -> String {
    s.chars().skip(start).take(end.saturating_sub(start)).collect()
}

fn slice_ascii(s: &str, start: usize, end: usize) -> &str {
    s.get(start..end).unwrap_or("")
}

fn quote_num(quote: &Value, key: &str) -> f64 {
    if quote.is_object() {
        field_num(quote, key)
    } else {
        f64::NAN
    }
}

// ---------- 上游请求与缓存 ----------

fn http() -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_millis(8000))
            .build()
            .expect("build http client")
    })
}

struct CacheEntry {
    value: Value,
    exp: Instant,
}

fn cache_store() -> &'static Mutex<HashMap<String, CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &str) -> Option<Value> {
    let store = cache_store().lock().unwrap_or_else(|e| e.into_inner());
    store
        .get(key)
        .filter(|hit| hit.exp > Instant::now())
        .map(|hit| hit.value.clone())
}

fn cache_put(key: &str, ttl_ms: u64, value: &Value) {
    let mut store = cache_store().lock().unwrap_or_else(|e| e.into_inner());
    if store.len() > 120 {
        store.clear();
    }
    store.insert(
        key.to_string(),
        CacheEntry {
            value: value.clone(),
            exp: Instant::now() + Duration::from_millis(ttl_ms),
        },
    );
}

async fn cached<F, Fut>(key: &str, ttl_ms: u64, loader: F) -> ApiResult<Value>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ApiResult<Value>>,
{
    if let Some(hit) = cache_get(key) {
        return Ok(hit);
    }
    let value = loader().await?;
    cache_put(key, ttl_ms, &value);
    Ok(value)
}

#[derive(Clone, Copy)]
enum Source {
    Em,
    Sina,
    Tencent,
}

fn request(url: &str, source: Source) -> reqwest::RequestBuilder {
    let req = http().get(url).header(reqwest::header::USER_AGENT, UA);
    match source {
        Source::Em => req
            .header(reqwest::header::REFERER, "https://quote.eastmoney.com/")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/plain, */*",
            ),
        Source::Sina => req.header(reqwest::header::REFERER, "https://finance.sina.com.cn/"),
        Source::Tencent => req
            .header(reqwest::header::REFERER, "https://gu.qq.com/")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/plain, */*",
            ),
    }
}

async fn fetch_json(url: &str, source: Source) -> ApiResult<Value> {
    let res = request(url, source)
        .send()
        .await
        .map_err(|_| ApiError::new(504, ERR_TIMEOUT))?;
    if !res.status().is_success() {
        return Err(ApiError::new(
            502,
            format!("行情服务异常（HTTP {}）", res.status().as_u16()),
        ));
    }
    let bytes = res
        .bytes()
        .await
        .map_err(|_| ApiError::new(502, ERR_PARSE))?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::new(502, ERR_PARSE))
}

async fn fetch_text(url: &str, source: Source) -> ApiResult<String> {
    let res = request(url, source)
        .send()
        .await
        .map_err(|_| ApiError::new(504, ERR_TIMEOUT))?;
    if !res.status().is_success() {
        return Err(ApiError::new(
            502,
            format!("行情服务异常（HTTP {}）", res.status().as_u16()),
        ));
    }
    res.text()
        .await
        .map_err(|_| ApiError::new(502, ERR_PARSE))
}

// ---------- K 线 / 分时点结构 ----------

#[derive(Debug, Clone)]
struct Bar {
    time: String,
    open: f64,
    high: f64,
    low: f64,
    close: f64,
    vol: f64,
    amt: f64,
}

impl Bar {
    fn to_json(&self) -> Value {
        json!([
            self.time,
            self.open,
            self.high,
            self.low,
            self.close,
            self.vol,
            self.amt
        ])
    }

    fn from_json(v: &Value) -> Option<Self> {
        let a = v.as_array()?;
        if a.len() < 7 {
            return None;
        }
        Some(Self {
            time: a[0].as_str()?.to_string(),
            open: a[1].as_f64()?,
            high: a[2].as_f64()?,
            low: a[3].as_f64()?,
            close: a[4].as_f64()?,
            vol: a[5].as_f64()?,
            amt: a[6].as_f64()?,
        })
    }
}

fn bars_to_value(bars: &[Bar]) -> Value {
    Value::Array(bars.iter().map(Bar::to_json).collect())
}

fn bars_from_value(v: &Value) -> Vec<Bar> {
    v.as_array()
        .map(|arr| arr.iter().filter_map(Bar::from_json).collect())
        .unwrap_or_default()
}

#[derive(Debug, Clone)]
struct KlineData {
    code: String,
    name: String,
    decimal: u32,
    bars: Vec<Bar>,
}

impl KlineData {
    fn to_value(&self) -> Value {
        json!({
            "code": self.code,
            "name": self.name,
            "decimal": self.decimal,
            "bars": bars_to_value(&self.bars),
        })
    }

    fn from_value(v: &Value) -> Option<Self> {
        Some(Self {
            code: v.get("code")?.as_str()?.to_string(),
            name: v.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            decimal: v.get("decimal").and_then(|x| x.as_u64()).unwrap_or(2) as u32,
            bars: bars_from_value(v.get("bars")?),
        })
    }
}

/// 分时日数据：grain 为 "1m" 或 "5m"；points 为 [time, price, avg, volLots, amount]。
#[derive(Debug, Clone)]
struct TrendDay {
    date: String,
    points: Vec<Value>,
    pre_close: f64,
    grain: &'static str,
}

impl TrendDay {
    fn new(date: String, points: Vec<Value>) -> Self {
        Self {
            date,
            points,
            pre_close: 0.0,
            grain: "1m",
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "date": self.date,
            "preClose": self.pre_close,
            "grain": self.grain,
            "points": self.points,
        })
    }

    fn first_price(&self) -> Option<f64> {
        self.points
            .first()
            .and_then(|p| p.get(1))
            .and_then(|v| v.as_f64())
    }

    fn last_price(&self) -> Option<f64> {
        self.points
            .last()
            .and_then(|p| p.get(1))
            .and_then(|v| v.as_f64())
    }
}

struct TencentToday {
    name: String,
    decimal: u32,
    pre_close: f64,
    days: Vec<TrendDay>,
}

/// 解析腾讯分时 JSON（UTF-8）：[HHMM, 价格, 累计成交量(手), 累计成交额(元)]。
/// 过滤集合竞价/盘后，只保留 09:30–11:30 与 13:01–15:00；成交量和成交额转为每分钟增量。
fn parse_tencent_minute(parsed: &ParsedStock, node: &Value) -> ApiResult<TencentToday> {
    let qt = node
        .get("qt")
        .and_then(|x| x.get(&parsed.symbol))
        .and_then(Value::as_array);
    let rows = node
        .get("data")
        .and_then(|d| d.get("data"))
        .and_then(Value::as_array);
    let raw_date = node
        .get("data")
        .and_then(|d| d.get("date"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let (Some(qt), Some(rows)) = (qt, rows) else {
        return Err(ApiError::new(502, "分时数据解析失败"));
    };
    if raw_date.len() != 8 || !is_digits(raw_date.as_bytes()) {
        return Err(ApiError::new(502, "分时数据解析失败"));
    }
    let date = format!("{}-{}-{}", &raw_date[0..4], &raw_date[4..6], &raw_date[6..8]);
    let name = qt.get(1).and_then(Value::as_str).unwrap_or("").to_string();
    let mut pre_close = qt.get(4).map(|v| num(Some(v))).unwrap_or(0.0);
    if !(pre_close > 0.0) {
        pre_close = 0.0;
    }
    let typical_only = get_limit_pct(parsed, &name).is_none();
    let mut records: Vec<(String, f64, f64, f64, f64, f64)> = Vec::new();
    let mut prev_vol = 0.0;
    let mut prev_amt = 0.0;
    let mut cum_vol = 0.0;
    let mut cum_pv = 0.0;
    let mut low = f64::INFINITY;
    let mut high = f64::NEG_INFINITY;
    for row in rows {
        let Some(line) = row.as_str() else {
            continue;
        };
        let parts: Vec<&str> = line.trim().split_whitespace().collect();
        if parts.len() < 4 || parts[0].len() != 4 || !is_digits(parts[0].as_bytes()) {
            continue;
        }
        let hhmm = parts[0];
        let minutes = parse_num_str(&hhmm[0..2]) * 60.0 + parse_num_str(&hhmm[2..4]);
        let in_session = (570.0..=690.0).contains(&minutes) || (781.0..=900.0).contains(&minutes);
        if !in_session {
            continue;
        }
        let price = parse_num_str(parts[1]);
        let total_vol = parse_num_str(parts[2]);
        let total_amt = parse_num_str(parts[3]);
        if !(price > 0.0)
            || !(total_vol >= 0.0)
            || !(total_amt >= 0.0)
            || !(price + total_vol + total_amt).is_finite()
        {
            continue;
        }
        let d_vol = (total_vol - prev_vol).max(0.0);
        let d_amt = (total_amt - prev_amt).max(0.0);
        prev_vol = total_vol;
        prev_amt = total_amt;
        cum_vol += d_vol;
        cum_pv += price * d_vol;
        let avg_amount = if total_vol > 0.0 && total_amt > 0.0 {
            total_amt / (total_vol * 100.0)
        } else {
            f64::NAN
        };
        let avg_typical = if cum_vol > 0.0 { cum_pv / cum_vol } else { price };
        records.push((
            format!("{}:{}", &hhmm[0..2], &hhmm[2..4]),
            price,
            d_vol,
            d_amt,
            avg_amount,
            avg_typical,
        ));
        low = low.min(price);
        high = high.max(price);
    }
    if records.is_empty() {
        return Err(ApiError::new(502, "分时数据为空"));
    }
    let mut points = Vec::with_capacity(records.len());
    for &(ref time, price, d_vol, d_amt, avg_amount, avg_typical) in &records {
        let mut avg = if typical_only { avg_typical } else { avg_amount };
        if !avg.is_finite() || !(avg > 0.0) || !(avg >= low * 0.9 && avg <= high * 1.1) {
            avg = avg_typical;
        }
        if !avg.is_finite() || !(avg > 0.0) {
            avg = price;
        }
        points.push(json!([time, price, avg, d_vol, d_amt]));
    }
    if !(pre_close > 0.0) {
        pre_close = records[0].1;
    }
    let day = TrendDay {
        date: date.clone(),
        points,
        pre_close,
        grain: "1m",
    };
    Ok(TencentToday {
        name,
        decimal: fallback_decimal(parsed),
        pre_close,
        days: vec![day],
    })
}

async fn fetch_tencent_minute_node(parsed: &ParsedStock) -> ApiResult<Value> {
    let key = format!("txminute:{}", parsed.symbol);
    cached(&key, 2000, || async {
        let url = format!(
            "https://web.ifzq.gtimg.cn/appstock/app/minute/query?code={}",
            parsed.symbol
        );
        let json = fetch_json(&url, Source::Tencent).await?;
        let node = json
            .get("data")
            .and_then(|d| d.get(&parsed.symbol))
            .cloned()
            .ok_or_else(|| ApiError::new(502, "分时数据为空"))?;
        let has_rows = node
            .get("data")
            .and_then(|d| d.get("data"))
            .and_then(Value::as_array)
            .map(|rows| !rows.is_empty())
            .unwrap_or(false);
        if !has_rows {
            return Err(ApiError::new(502, "分时数据为空"));
        }
        Ok(node)
    })
    .await
}

async fn fetch_quote(parsed: &ParsedStock) -> ApiResult<Value> {
    let key = format!("quote:{}", parsed.secid);
    cached(&key, 2000, || async {
        if let Ok(node) = fetch_tencent_minute_node(parsed).await {
            if let Ok(d) = parse_tencent_minute(parsed, &node) {
                return Ok(json!({
                    "name": d.name,
                    "decimal": d.decimal,
                    "preClose": if d.pre_close > 0.0 { json!(d.pre_close) } else { Value::Null },
                    "upper": Value::Null,
                    "lower": Value::Null,
                }));
            }
        }
        let url = format!(
            "https://push2.eastmoney.com/api/qt/stock/get?secid={}&fields=f43,f51,f52,f57,f58,f59,f60,f170",
            parsed.secid
        );
        let json = fetch_json(&url, Source::Em).await?;
        let d = match json.get("data") {
            Some(d) if d.is_object() => d,
            _ => return Ok(Value::Null),
        };
        let decimal = normalize_decimal(field_num(d, "f59"), 2);
        let scale = 10f64.powi(decimal as i32);
        let pre_close = field_num(d, "f60");
        let upper = field_num(d, "f51");
        let lower = field_num(d, "f52");
        Ok(json!({
            "name": field_str(d, "f58").unwrap_or(""),
            "decimal": decimal,
            "preClose": if pre_close > 0.0 { json!(pre_close / scale) } else { Value::Null },
            "upper": if upper > 0.0 { json!(upper / scale) } else { Value::Null },
            "lower": if lower > 0.0 { json!(lower / scale) } else { Value::Null },
        }))
    })
    .await
}

fn resolve_limits(
    parsed: &ParsedStock,
    name: &str,
    pre_close: f64,
    decimal: u32,
    quote: &Value,
) -> Value {
    let pct = get_limit_pct(parsed, name);
    let upper = quote_num(quote, "upper");
    let lower = quote_num(quote, "lower");
    if upper > 0.0 && lower > 0.0 {
        return json!({ "upper": upper, "lower": lower, "pct": pct });
    }
    price_limits_from_pct(pre_close, decimal, pct)
}

async fn fetch_trends(
    parsed: &ParsedStock,
    host: &str,
    ndays: u32,
    cache: Option<(&str, u64)>,
) -> ApiResult<Value> {
    let url = format!(
        "https://{host}/api/qt/stock/trends2/get?secid={}&{EM_TRENDS_FIELDS}&ndays={ndays}",
        parsed.secid
    );
    let load = || async {
        let json = fetch_json(&url, Source::Em).await?;
        match json.get("data") {
            Some(d) if !d.is_null() => Ok(d.clone()),
            _ => Err(ApiError::new(404, ERR_NOT_FOUND)),
        }
    };
    match cache {
        Some((key, ttl_ms)) => cached(key, ttl_ms, load).await,
        None => load().await,
    }
}

fn parse_trend_days(trends: Option<&Value>, recompute_avg: bool) -> Vec<TrendDay> {
    let Some(rows) = trends.and_then(|t| t.as_array()) else {
        return Vec::new();
    };
    struct DayAccum {
        points: Vec<Value>,
        pv: f64,
        vol: f64,
    }
    let mut map: BTreeMap<String, DayAccum> = BTreeMap::new();
    for row in rows {
        let Some(line) = row.as_str() else {
            continue;
        };
        let f: Vec<&str> = line.split(',').collect();
        if f.len() < 8 {
            continue;
        }
        let date = slice_chars(f[0], 0, 10);
        let time = slice_chars(f[0], 11, 16);
        let price = parse_num_str(f[2]);
        let vol = parse_num_str(f[5]);
        let amt = parse_num_str(f[6]);
        let api_avg = parse_num_str(f[7]);
        if !valid_hhmm(&time) || !(price > 0.0) || !(api_avg > 0.0) {
            continue;
        }
        let vol_out = if vol.is_finite() && vol > 0.0 { vol } else { 0.0 };
        let amt_out = if amt.is_finite() && amt > 0.0 { amt } else { 0.0 };
        let day = map.entry(date).or_insert_with(|| DayAccum {
            points: Vec::new(),
            pv: 0.0,
            vol: 0.0,
        });
        let avg = if recompute_avg {
            // 指数的接口均价不在指数点位量级，改用成交量加权的分时均价
            day.pv += price * vol_out;
            day.vol += vol_out;
            if day.vol > 0.0 {
                day.pv / day.vol
            } else {
                price
            }
        } else {
            api_avg
        };
        day.points.push(json!([time, price, avg, vol_out, amt_out]));
    }
    map.into_iter()
        .map(|(date, acc)| TrendDay::new(date, acc.points))
        .collect()
}

async fn fetch_em_kline_primary(
    parsed: &ParsedStock,
    klt: u32,
    fqt: u32,
    lmt: u32,
) -> ApiResult<KlineData> {
    let url = format!(
        "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={}&{EM_KLINE_FIELDS}&klt={klt}&fqt={fqt}&end=20500101&lmt={lmt}",
        parsed.secid
    );
    let json = fetch_json(&url, Source::Em).await?;
    let Some(d) = json.get("data").filter(|d| d.is_object()) else {
        return Err(ApiError::new(404, "未找到该股票的历史行情"));
    };
    let rows = d
        .get("klines")
        .and_then(|k| k.as_array())
        .ok_or_else(|| ApiError::new(404, "未找到该股票的历史行情"))?;
    let mut bars = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(line) = row.as_str() else {
            continue;
        };
        let f: Vec<&str> = line.split(',').collect();
        let open = fnum(&f, 1);
        let close = fnum(&f, 2);
        let high = fnum(&f, 3);
        let low = fnum(&f, 4);
        let vol = fnum(&f, 5);
        let amt = fnum(&f, 6);
        if ![open, close, high, low]
            .iter()
            .all(|v| v.is_finite() && *v > 0.0)
        {
            continue;
        }
        bars.push(Bar {
            time: f[0].to_string(),
            open,
            high,
            low,
            close,
            vol: if vol.is_finite() && vol > 0.0 { vol } else { 0.0 },
            amt: if amt.is_finite() && amt > 0.0 { amt } else { 0.0 },
        });
    }
    let code = field_str(d, "code")
        .filter(|s| !s.is_empty())
        .unwrap_or(&parsed.code)
        .to_string();
    Ok(KlineData {
        code,
        name: field_str(d, "name").unwrap_or("").to_string(),
        decimal: normalize_decimal(field_num(d, "decimal"), 2),
        bars,
    })
}

/// 新浪 K 线（不复权）：scale=5/30 分钟、240 日、1200 周；成交量单位股换算为手。
async fn fetch_sina_kline_bars(parsed: &ParsedStock, scale: u32, lmt: u32) -> ApiResult<Vec<Bar>> {
    let url = format!(
        "https://quotes.sina.cn/cn/api/jsonp_v2.php/x/CN_MarketDataService.getKLineData?symbol={}&scale={scale}&ma=no&datalen={lmt}",
        parsed.symbol
    );
    let text = fetch_text(&url, Source::Sina).await?;
    let arr: Value = serde_json::from_str(extract_sina_json(&text))
        .map_err(|_| ApiError::new(502, "K线数据解析失败"))?;
    let rows = match arr.as_array() {
        Some(rows) if !rows.is_empty() => rows,
        _ => return Err(ApiError::new(502, "K线数据为空")),
    };
    let intraday = scale < 240;
    let mut bars = Vec::with_capacity(rows.len());
    for b in rows {
        let raw_day = b.get("day").and_then(|v| v.as_str()).unwrap_or("");
        let time = if intraday {
            slice_chars(raw_day, 0, 16)
        } else {
            slice_chars(raw_day, 0, 10)
        };
        if !(if intraday { valid_time16(&time) } else { is_date_str(&time) }) {
            continue;
        }
        let open = field_num(b, "open");
        let high = field_num(b, "high");
        let low = field_num(b, "low");
        let close = field_num(b, "close");
        if ![open, high, low, close]
            .iter()
            .all(|v| v.is_finite() && *v > 0.0)
        {
            continue;
        }
        let vol_shares = field_num(b, "volume");
        let amt = field_num(b, "amount");
        bars.push(Bar {
            time,
            open,
            high,
            low,
            close,
            vol: if vol_shares.is_finite() && vol_shares > 0.0 {
                vol_shares / 100.0
            } else {
                0.0
            },
            amt: if amt.is_finite() && amt > 0.0 { amt } else { 0.0 },
        });
    }
    if bars.is_empty() {
        return Err(ApiError::new(502, "K线数据为空"));
    }
    Ok(bars)
}

fn row_num(row: &[Value], idx: usize) -> f64 {
    row.get(idx).map(|v| num(Some(v))).unwrap_or(f64::NAN)
}

/// 腾讯前复权日 / 周 K：[日期, 开, 收, 高, 低, 量(手)]。
async fn fetch_tencent_qfq_bars(
    parsed: &ParsedStock,
    period: &str,
    lmt: u32,
) -> ApiResult<(Vec<Bar>, String)> {
    let url = format!(
        "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={},{period},,,{lmt},qfq",
        parsed.symbol
    );
    let json = fetch_json(&url, Source::Tencent).await?;
    let Some(node) = json.get("data").and_then(|d| d.get(&parsed.symbol)) else {
        return Err(ApiError::new(502, "K线数据为空"));
    };
    let qfq_key = format!("qfq{period}");
    let rows = node
        .get(&qfq_key)
        .or_else(|| node.get(period))
        .and_then(|v| v.as_array())
        .filter(|r| !r.is_empty())
        .ok_or_else(|| ApiError::new(502, "K线数据为空"))?;
    let mut bars = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(r) = row.as_array() else { continue };
        let time = slice_chars(r.first().and_then(|v| v.as_str()).unwrap_or(""), 0, 10);
        if !is_date_str(&time) {
            continue;
        }
        let open = row_num(r, 1);
        let close = row_num(r, 2);
        let high = row_num(r, 3);
        let low = row_num(r, 4);
        let vol = row_num(r, 5);
        if ![open, high, low, close]
            .iter()
            .all(|v| v.is_finite() && *v > 0.0)
        {
            continue;
        }
        bars.push(Bar {
            time,
            open,
            high,
            low,
            close,
            vol: if vol.is_finite() && vol > 0.0 { vol } else { 0.0 },
            amt: 0.0,
        });
    }
    if bars.is_empty() {
        return Err(ApiError::new(502, "K线数据为空"));
    }
    let name = node
        .get("qt")
        .and_then(|q| q.get(&parsed.symbol))
        .and_then(|q| q.as_array())
        .and_then(|q| q.get(1))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok((bars, name))
}

/// 腾讯分钟 K（不复权）：[yyyyMMddHHmm, 开, 收, 高, 低, 量]。
async fn fetch_tencent_mkline_bars(
    parsed: &ParsedStock,
    period: &str,
    lmt: u32,
) -> ApiResult<Vec<Bar>> {
    let url = format!(
        "https://ifzq.gtimg.cn/appstock/app/kline/mkline?param={},{period},,,{lmt}",
        parsed.symbol
    );
    let json = fetch_json(&url, Source::Tencent).await?;
    let rows = json
        .get("data")
        .and_then(|d| d.get(&parsed.symbol))
        .and_then(|n| n.get(period))
        .and_then(|v| v.as_array())
        .filter(|r| !r.is_empty())
        .ok_or_else(|| ApiError::new(502, "K线数据为空"))?;
    let mut bars = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(r) = row.as_array() else { continue };
        let raw = r.first().and_then(|v| v.as_str()).unwrap_or("");
        let time = if raw.len() == 12 && raw.bytes().all(|b| b.is_ascii_digit()) {
            format!(
                "{}-{}-{} {}:{}",
                &raw[0..4],
                &raw[4..6],
                &raw[6..8],
                &raw[8..10],
                &raw[10..12]
            )
        } else if raw.len() == 8 && raw.bytes().all(|b| b.is_ascii_digit()) {
            format!("{}-{}-{}", &raw[0..4], &raw[4..6], &raw[6..8])
        } else {
            continue;
        };
        let open = row_num(r, 1);
        let close = row_num(r, 2);
        let high = row_num(r, 3);
        let low = row_num(r, 4);
        let vol = row_num(r, 5);
        if ![open, high, low, close]
            .iter()
            .all(|v| v.is_finite() && *v > 0.0)
        {
            continue;
        }
        bars.push(Bar {
            time,
            open,
            high,
            low,
            close,
            vol: if vol.is_finite() && vol > 0.0 { vol } else { 0.0 },
            amt: 0.0,
        });
    }
    if bars.is_empty() {
        return Err(ApiError::new(502, "K线数据为空"));
    }
    Ok(bars)
}

/// 用前复权日线与不复权日线的收盘价比例，把不复权分钟 K 调整为前复权价格。
async fn adjust_minute_bars_qfq(parsed: &ParsedStock, mut bars: Vec<Bar>, lmt: u32) -> Vec<Bar> {
    if bars.is_empty() {
        return bars;
    }
    let day_lmt = ((lmt as f64 / 8.0).ceil() as u32 + 10).clamp(30, 300);
    let qfq = fetch_tencent_qfq_bars(parsed, "day", day_lmt).await.ok();
    let raw = fetch_sina_kline_bars(parsed, 240, day_lmt).await.ok();
    let (Some((qfq_bars, _)), Some(raw_bars)) = (qfq, raw) else {
        return bars;
    };
    let qfq_close: HashMap<&str, f64> = qfq_bars
        .iter()
        .map(|b| (b.time.as_str(), b.close))
        .collect();
    let mut ratios: HashMap<&str, f64> = HashMap::new();
    for b in &raw_bars {
        if let Some(&qc) = qfq_close.get(b.time.as_str()) {
            if b.close > 0.0 && qc > 0.0 {
                ratios.insert(b.time.as_str(), qc / b.close);
            }
        }
    }
    if ratios.is_empty() {
        return bars;
    }
    for bar in &mut bars {
        let date = bar.time.get(0..10).unwrap_or("");
        if let Some(&r) = ratios.get(date) {
            if r > 0.0 && (r - 1.0).abs() >= 1e-9 {
                let scale = |v: f64| (v * r * 10_000.0).round() / 10_000.0;
                bar.open = scale(bar.open);
                bar.high = scale(bar.high);
                bar.low = scale(bar.low);
                bar.close = scale(bar.close);
            }
        }
    }
    bars
}

fn fallback_decimal(parsed: &ParsedStock) -> u32 {
    let c = parsed.code.as_str();
    if parsed.market == "sh"
        && (c.starts_with('5')
            || (c.starts_with('1')
                && c.as_bytes().get(1).map(|b| b.is_ascii_digit()).unwrap_or(false)))
    {
        return 3;
    }
    if parsed.market == "sz" && (c.starts_with("15") || c.starts_with("16") || c.starts_with("17") || c.starts_with("18")) {
        return 3;
    }
    2
}

/// 东方财富 K 线失败时的备用数据源：新浪（分钟 / 日 / 周）与腾讯（前复权日 / 周、分钟 K）。
async fn fetch_fallback_kline(
    parsed: &ParsedStock,
    klt: u32,
    fqt: u32,
    lmt: u32,
) -> ApiResult<KlineData> {
    let (bars, name, decimal) = if klt == 5 || klt == 30 {
        let mut bars = match fetch_sina_kline_bars(parsed, klt, lmt).await {
            Ok(b) => b,
            Err(_) => fetch_tencent_mkline_bars(parsed, &format!("m{klt}"), lmt).await?,
        };
        if fqt == 1 {
            bars = adjust_minute_bars_qfq(parsed, bars, lmt).await;
        }
        (bars, String::new(), fallback_decimal(parsed))
    } else if klt == 101 || klt == 102 {
        let period = if klt == 101 { "day" } else { "week" };
        let scale = if klt == 101 { 240 } else { 1200 };
        if fqt == 1 {
            let tencent = fetch_tencent_qfq_bars(parsed, period, lmt).await.ok();
            let min_bars = (lmt as usize).min(10);
            if let Some((bars, name)) = tencent.as_ref().filter(|(b, _)| b.len() >= min_bars) {
                (bars.clone(), name.clone(), fallback_decimal(parsed))
            } else {
                match fetch_sina_kline_bars(parsed, scale, lmt).await {
                    Ok(bars) => (bars, String::new(), fallback_decimal(parsed)),
                    Err(err) => match tencent {
                        Some((bars, name)) if !bars.is_empty() => {
                            (bars, name, fallback_decimal(parsed))
                        }
                        _ => return Err(err),
                    },
                }
            }
        } else {
            (
                fetch_sina_kline_bars(parsed, scale, lmt).await?,
                String::new(),
                fallback_decimal(parsed),
            )
        }
    } else if klt == 1 {
        (
            fetch_tencent_mkline_bars(parsed, "m1", lmt).await?,
            String::new(),
            fallback_decimal(parsed),
        )
    } else {
        return Err(ApiError::new(400, "不支持的K线周期"));
    };
    if bars.is_empty() {
        return Err(ApiError::new(502, "K线数据为空"));
    }
    Ok(KlineData {
        code: parsed.code.clone(),
        name,
        decimal,
        bars,
    })
}

// 东方财富 K 线接口异常时短时间跳过主源，直接走备用源，避免每次请求都等待超时
static EM_KLINE_FAIL_UNTIL: AtomicI64 = AtomicI64::new(0);

async fn load_kline_with_fallback(
    parsed: &ParsedStock,
    klt: u32,
    fqt: u32,
    lmt: u32,
) -> ApiResult<KlineData> {
    let mut primary_err: Option<ApiError> = None;
    if now_ms() >= EM_KLINE_FAIL_UNTIL.load(Ordering::Relaxed) {
        match fetch_em_kline_primary(parsed, klt, fqt, lmt).await {
            Ok(k) => {
                EM_KLINE_FAIL_UNTIL.store(0, Ordering::Relaxed);
                if !k.bars.is_empty() {
                    return Ok(k);
                }
            }
            Err(err) => {
                primary_err = Some(err);
                EM_KLINE_FAIL_UNTIL.store(now_ms() + 30_000, Ordering::Relaxed);
            }
        }
    }
    match fetch_fallback_kline(parsed, klt, fqt, lmt).await {
        Ok(k) => Ok(k),
        Err(err) => Err(primary_err.unwrap_or(err)),
    }
}

async fn fetch_em_kline(
    parsed: &ParsedStock,
    klt: u32,
    fqt: u32,
    lmt: u32,
    cache: Option<(&str, u64)>,
) -> ApiResult<KlineData> {
    let value = match cache {
        Some((key, ttl_ms)) => {
            cached(key, ttl_ms, || async {
                let k = load_kline_with_fallback(parsed, klt, fqt, lmt).await?;
                Ok(k.to_value())
            })
            .await?
        }
        None => load_kline_with_fallback(parsed, klt, fqt, lmt)
            .await?
            .to_value(),
    };
    KlineData::from_value(&value).ok_or_else(|| ApiError::new(502, ERR_PARSE))
}

async fn fetch_raw_daily(parsed: &ParsedStock, lmt: u32) -> ApiResult<Vec<Bar>> {
    let key = format!("daily0:{}:{lmt}", parsed.secid);
    fetch_em_kline(parsed, 101, 0, lmt, Some((key.as_str(), 20_000)))
        .await
        .map(|k| k.bars)
}

fn prev_close_before(daily: &[Bar], date: &str) -> Option<f64> {
    let mut prev = None;
    for b in daily {
        if b.time.as_str() < date {
            prev = Some(b.close);
        } else {
            break;
        }
    }
    prev
}

/// 新浪 1 分钟 K 线：JSONP 包装，成交量单位为股，统一换算为手。
async fn fetch_sina_1m_bars(
    parsed: &ParsedStock,
    datalen: u32,
    cache_key: &str,
) -> ApiResult<Vec<Bar>> {
    let value = cached(cache_key, 4000, || async {
        let url = format!(
            "https://quotes.sina.cn/cn/api/jsonp_v2.php/x/CN_MarketDataService.getKLineData?symbol={}&scale=1&ma=no&datalen={}",
            parsed.symbol, datalen
        );
        let text = fetch_text(&url, Source::Sina).await?;
        let arr: Value = serde_json::from_str(extract_sina_json(&text))
            .map_err(|_| ApiError::new(502, "1分钟K线数据解析失败"))?;
        let rows = match arr.as_array() {
            Some(rows) if !rows.is_empty() => rows,
            _ => return Err(ApiError::new(502, "1分钟K线数据为空")),
        };
        let mut bars = Vec::with_capacity(rows.len());
        for b in rows {
            let raw_day = b.get("day").and_then(|v| v.as_str()).unwrap_or("");
            let time = slice_chars(raw_day, 0, 16);
            let open = field_num(b, "open");
            let high = field_num(b, "high");
            let low = field_num(b, "low");
            let close = field_num(b, "close");
            let vol_shares = field_num(b, "volume");
            let amt = field_num(b, "amount");
            if !valid_time16(&time) {
                continue;
            }
            if ![open, high, low, close]
                .iter()
                .all(|v| v.is_finite() && *v > 0.0)
            {
                continue;
            }
            bars.push(Bar {
                time,
                open,
                high,
                low,
                close,
                vol: if vol_shares.is_finite() && vol_shares > 0.0 {
                    vol_shares / 100.0
                } else {
                    0.0
                },
                amt: if amt.is_finite() && amt > 0.0 { amt } else { 0.0 },
            });
        }
        if bars.is_empty() {
            return Err(ApiError::new(502, "1分钟K线数据为空"));
        }
        Ok(bars_to_value(&bars))
    })
    .await?;
    Ok(bars_from_value(&value))
}

async fn fetch_sina_1m(parsed: &ParsedStock) -> ApiResult<Vec<Bar>> {
    let key = format!("sina1m:{}", parsed.symbol);
    fetch_sina_1m_bars(parsed, 1000, &key).await
}

async fn fetch_sina_1m_range(parsed: &ParsedStock) -> ApiResult<Vec<Bar>> {
    let key = format!("sina1m_range:{}", parsed.symbol);
    fetch_sina_1m_bars(parsed, 1300, &key).await
}

/// 等价于 server.js 的 /\((\[.*\])\)\s*;?\s*$/：取 JSONP 括号内的数组文本，否则整段按 JSON 解析。
fn extract_sina_json(text: &str) -> &str {
    let t = text.trim();
    let bytes = t.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    if end > 0 && bytes[end - 1] == b';' {
        end -= 1;
        while end > 0 && bytes[end - 1].is_ascii_whitespace() {
            end -= 1;
        }
    }
    if end > 0 && bytes[end - 1] == b')' {
        let before = &t[..end - 1];
        if let Some(open) = before.rfind('(') {
            let inner = &before[open + 1..];
            if inner.starts_with('[')
                && inner.ends_with(']')
                && !inner.contains('\n')
                && !inner.contains('\r')
            {
                return inner;
            }
        }
    }
    t
}

async fn fetch_1m_bars(parsed: &ParsedStock) -> ApiResult<(Vec<Bar>, &'static str)> {
    match fetch_sina_1m(parsed).await {
        Ok(bars) => Ok((bars, "sina")),
        Err(_) => {
            let key = format!("em1m:{}", parsed.secid);
            let k = fetch_em_kline(parsed, 1, 1, 300, Some((key.as_str(), 4000))).await?;
            Ok((k.bars, "em"))
        }
    }
}

/// 将 5 分钟 K 线按交易日还原为分时点：[time, close, 累计均价, 成交量(手), 成交额]。
fn aggregate_5m_days(bars: &[Bar], typical_only: bool) -> Vec<TrendDay> {
    let mut groups: Vec<(String, Vec<&Bar>)> = Vec::new();
    for b in bars {
        let date = slice_ascii(&b.time, 0, 10).to_string();
        match groups.last_mut() {
            Some((d, rows)) if *d == date => rows.push(b),
            _ => groups.push((date, vec![b])),
        }
    }
    let mut days = Vec::with_capacity(groups.len());
    for (date, rows) in groups {
        let mut cum_vol = 0.0;
        let mut cum_amt = 0.0;
        let mut cum_pv = 0.0;
        let mut day_min = f64::INFINITY;
        let mut day_max = f64::NEG_INFINITY;
        let mut points = Vec::with_capacity(rows.len());
        for b in rows {
            let time = slice_ascii(&b.time, 11, 16).to_string();
            cum_vol += b.vol;
            cum_amt += b.amt;
            cum_pv += ((b.high + b.low + b.close) / 3.0) * b.vol;
            if b.low < day_min {
                day_min = b.low;
            }
            if b.high > day_max {
                day_max = b.high;
            }
            let mut avg;
            if typical_only {
                // 指数没有成交额/股数口径的 VWAP，用典型价成交量加权近似
                avg = if cum_vol > 0.0 {
                    cum_pv / cum_vol
                } else {
                    b.close
                };
            } else {
                avg = if cum_vol > 0.0 && cum_amt > 0.0 {
                    cum_amt / (cum_vol * 100.0)
                } else {
                    b.close
                };
                // 均价明显偏离当日价格区间说明成交额单位异常，退回典型价加权
                if cum_vol > 0.0
                    && !(avg >= day_min * 0.9 && avg <= day_max * 1.1)
                {
                    avg = cum_pv / cum_vol;
                }
            }
            if !(avg > 0.0) {
                avg = b.close;
            }
            points.push(json!([time, b.close, avg, b.vol, b.amt]));
        }
        days.push(TrendDay {
            date,
            points,
            pre_close: 0.0,
            grain: "5m",
        });
    }
    days
}

// ---------- 分时数据构建 ----------

async fn build_today(parsed: &ParsedStock) -> ApiResult<Value> {
    if let Ok(node) = fetch_tencent_minute_node(parsed).await {
        if let Ok(d) = parse_tencent_minute(parsed, &node) {
            let name = first_name(&[Some(d.name.as_str())], &parsed.code);
            let data_date = d.days.last().map(|x| x.date.clone()).unwrap_or_default();
            let (phase, label) = get_market_phase(now_secs(), &data_date);
            let limits = resolve_limits(parsed, &name, d.pre_close, d.decimal, &Value::Null);
            return Ok(json!({
                "symbol": parsed.symbol,
                "code": parsed.code,
                "market": parsed.market,
                "name": name,
                "decimal": d.decimal,
                "refClose": d.pre_close,
                "preClose": d.pre_close,
                "limits": limits,
                "date": data_date,
                "phase": phase,
                "phaseLabel": label,
                "updatedAt": now_ms(),
                "days": d.days.iter().map(TrendDay::to_json).collect::<Vec<_>>(),
            }));
        }
    }
    let (d_res, quote_res) = tokio::join!(
        fetch_trends(parsed, "push2.eastmoney.com", 1, None),
        fetch_quote(parsed)
    );
    let d = d_res?;
    let quote = quote_res.unwrap_or(Value::Null);

    let decimal = normalize_decimal(field_num(&d, "decimal"), 2);
    let name = first_name(
        &[field_str(&d, "name"), field_str(&quote, "name")],
        &parsed.code,
    );
    let mut days = parse_trend_days(d.get("trends"), get_limit_pct(parsed, &name).is_none());
    if days.len() > 1 {
        let last = days.pop().unwrap();
        days = vec![last];
    }
    let mut pre_close = field_num(&d, "preClose");
    if pre_close == 0.0 || pre_close.is_nan() {
        pre_close = field_num(&d, "prePrice");
    }
    if pre_close.is_nan() {
        pre_close = 0.0;
    }
    if !(pre_close > 0.0) {
        if let Some(p) = days.last().and_then(|x| x.first_price()) {
            pre_close = p;
        }
    }
    for day in &mut days {
        day.grain = "1m";
        day.pre_close = pre_close;
    }
    let data_date = days.last().map(|d| d.date.clone()).unwrap_or_default();
    let (phase, label) = get_market_phase(now_secs(), &data_date);
    let limits = resolve_limits(parsed, &name, pre_close, decimal, &quote);
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": name,
        "decimal": decimal,
        "refClose": pre_close,
        "preClose": pre_close,
        "limits": limits,
        "date": data_date,
        "phase": phase,
        "phaseLabel": label,
        "updatedAt": now_ms(),
        "days": days.iter().map(TrendDay::to_json).collect::<Vec<_>>(),
    }))
}

async fn build_range5_sina1m(parsed: &ParsedStock) -> ApiResult<Value> {
    let (bars_res, quote_res) =
        tokio::join!(fetch_sina_1m_range(parsed), fetch_quote(parsed));
    let bars = bars_res?;
    let quote = quote_res.unwrap_or(Value::Null);

    let name = first_name(&[field_str(&quote, "name")], &parsed.code);
    let decimal = normalize_decimal(quote_num(&quote, "decimal"), fallback_decimal(parsed));
    let mut all_groups = aggregate_5m_days(&bars, get_limit_pct(parsed, &name).is_none());
    if all_groups.is_empty() {
        return Err(ApiError::new(404, "暂无近5日分时数据"));
    }
    let before_close = if all_groups.len() > 5 {
        all_groups[all_groups.len() - 6].last_price()
    } else {
        None
    };
    let groups = if all_groups.len() > 5 {
        all_groups.split_off(all_groups.len() - 5)
    } else {
        all_groups
    };
    let mut ref_close = before_close
        .or_else(|| groups[0].first_price())
        .unwrap_or(0.0);
    if !(ref_close > 0.0) {
        ref_close = groups[0].first_price().unwrap_or(0.0);
    }
    let mut prev = ref_close;
    let mut days = Vec::with_capacity(groups.len());
    for mut g in groups {
        g.grain = "1m";
        g.pre_close = if prev > 0.0 {
            prev
        } else {
            g.first_price().unwrap_or(0.0)
        };
        prev = g.last_price().unwrap_or(prev);
        days.push(g);
    }
    let last = days.last_mut().unwrap();
    let q_pre = quote_num(&quote, "preClose");
    if q_pre > 0.0 {
        last.pre_close = q_pre;
    }
    let pre_close = last.pre_close;
    let last_date = last.date.clone();
    let (phase, label) = get_market_phase(now_secs(), &last_date);
    let limits = resolve_limits(parsed, &name, pre_close, decimal, &quote);
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": name,
        "decimal": decimal,
        "refClose": ref_close,
        "preClose": pre_close,
        "limits": limits,
        "date": last_date,
        "phase": phase,
        "phaseLabel": label,
        "updatedAt": now_ms(),
        "days": days.iter().map(TrendDay::to_json).collect::<Vec<_>>(),
    }))
}

async fn build_range5(parsed: &ParsedStock) -> ApiResult<Value> {
    match build_range5_sina1m(parsed).await {
        Ok(v) => Ok(v),
        Err(_) => build_range5_em(parsed).await,
    }
}

async fn build_range5_em(parsed: &ParsedStock) -> ApiResult<Value> {
    let trends_key = format!("trends5:{}", parsed.secid);
    let (d_res, quote_res, daily_res) = tokio::join!(
        fetch_trends(
            parsed,
            "push2his.eastmoney.com",
            5,
            Some((trends_key.as_str(), 4000))
        ),
        fetch_quote(parsed),
        fetch_raw_daily(parsed, 20)
    );
    let d = d_res?;
    let quote = quote_res.unwrap_or(Value::Null);
    let daily = daily_res.unwrap_or_default();

    let decimal = normalize_decimal(field_num(&d, "decimal"), 2);
    let name = first_name(
        &[field_str(&d, "name"), field_str(&quote, "name")],
        &parsed.code,
    );
    let mut days = parse_trend_days(d.get("trends"), get_limit_pct(parsed, &name).is_none());
    if days.is_empty() {
        return Err(ApiError::new(404, "暂无近5日分时数据"));
    }
    let ref_close = prev_close_before(&daily, &days[0].date)
        .or_else(|| days[0].first_price())
        .unwrap_or(0.0);
    let mut prev = ref_close;
    for day in &mut days {
        day.grain = "1m";
        day.pre_close = if prev > 0.0 {
            prev
        } else {
            day.first_price().unwrap_or(0.0)
        };
        prev = day.last_price().unwrap_or(prev);
    }
    let last = days.last_mut().unwrap();
    let q_pre = quote_num(&quote, "preClose");
    if q_pre > 0.0 {
        last.pre_close = q_pre;
    }
    let pre_close = last.pre_close;
    let last_date = last.date.clone();
    let (phase, label) = get_market_phase(now_secs(), &last_date);
    let limits = resolve_limits(parsed, &name, pre_close, decimal, &quote);
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": name,
        "decimal": decimal,
        "refClose": ref_close,
        "preClose": pre_close,
        "limits": limits,
        "date": last_date,
        "phase": phase,
        "phaseLabel": label,
        "updatedAt": now_ms(),
        "days": days.iter().map(TrendDay::to_json).collect::<Vec<_>>(),
    }))
}

async fn build_range10(parsed: &ParsedStock) -> ApiResult<Value> {
    let k_key = format!("k5u:{}", parsed.secid);
    let (k_res, quote_res) = tokio::join!(
        fetch_em_kline(parsed, 5, 0, 600, Some((k_key.as_str(), 4000))),
        fetch_quote(parsed)
    );
    let k = k_res?;
    let quote = quote_res.unwrap_or(Value::Null);
    let name = first_name(
        &[Some(k.name.as_str()), field_str(&quote, "name")],
        &parsed.code,
    );
    let mut groups = aggregate_5m_days(&k.bars, get_limit_pct(parsed, &name).is_none());
    // 起始日可能被 lmt 截断（不足 48 根 5 分钟K线），丢弃
    if !groups.is_empty() && groups[0].points.len() < 48 {
        groups.remove(0);
    }
    if groups.is_empty() {
        return Err(ApiError::new(404, "暂无10日分时数据"));
    }
    let start = groups.len().saturating_sub(10);
    let before_close = if start > 0 {
        groups[start - 1].last_price()
    } else {
        None
    };
    let picked = &groups[start..];
    let mut ref_close = before_close.or_else(|| picked[0].first_price()).unwrap_or(0.0);
    if !(ref_close > 0.0) {
        ref_close = picked[0].first_price().unwrap_or(0.0);
    }
    let mut prev = ref_close;
    let mut days = Vec::with_capacity(picked.len());
    for g in picked {
        let mut day = g.clone();
        day.pre_close = prev;
        day.grain = "5m";
        prev = day.last_price().unwrap_or(prev);
        days.push(day);
    }
    let last = days.last_mut().unwrap();
    let q_pre = quote_num(&quote, "preClose");
    if q_pre > 0.0 {
        last.pre_close = q_pre;
    }
    let pre_close = last.pre_close;
    let last_date = last.date.clone();
    let (phase, label) = get_market_phase(now_secs(), &last_date);
    let limits = resolve_limits(parsed, &name, pre_close, k.decimal, &quote);
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": name,
        "decimal": k.decimal,
        "refClose": ref_close,
        "preClose": pre_close,
        "limits": limits,
        "date": last_date,
        "phase": phase,
        "phaseLabel": label,
        "updatedAt": now_ms(),
        "days": days.iter().map(TrendDay::to_json).collect::<Vec<_>>(),
    }))
}

async fn build_history(parsed: &ParsedStock, date: &str) -> ApiResult<Value> {
    if !valid_ymd(date) {
        return Err(ApiError::new(400, "日期格式应为 YYYY-MM-DD"));
    }
    let t5_key = format!("trends5:{}", parsed.secid);
    let k5_key = format!("k5u_long:{}", parsed.secid);
    let (d5_res, quote_res, k5_res, daily_res) = tokio::join!(
        fetch_trends(
            parsed,
            "push2his.eastmoney.com",
            5,
            Some((t5_key.as_str(), 4000))
        ),
        fetch_quote(parsed),
        fetch_em_kline(parsed, 5, 0, 1728, Some((k5_key.as_str(), 15_000))),
        fetch_raw_daily(parsed, 45)
    );
    let d5 = d5_res.ok();
    let quote = quote_res.unwrap_or(Value::Null);
    let k5 = k5_res?;
    let daily = daily_res.unwrap_or_default();

    let trend_days = d5
        .as_ref()
        .map(|d| {
            let n = first_name(&[field_str(d, "name"), field_str(&quote, "name")], "");
            parse_trend_days(d.get("trends"), get_limit_pct(parsed, &n).is_none())
        })
        .unwrap_or_default();

    if let Some(ti) = trend_days.iter().position(|x| x.date == date) {
        let d5 = d5.as_ref().unwrap();
        let td = &trend_days[ti];
        let decimal = normalize_decimal(field_num(d5, "decimal"), 2);
        let name = first_name(
            &[field_str(d5, "name"), field_str(&quote, "name")],
            &parsed.code,
        );
        let mut prev_close = if ti > 0 {
            trend_days[ti - 1].last_price()
        } else {
            prev_close_before(&daily, date)
        };
        if !(prev_close.unwrap_or(0.0) > 0.0) {
            prev_close = td.first_price();
        }
        let prev_close = prev_close.unwrap_or(0.0);
        let latest_date = trend_days.last().unwrap().date.clone();
        let limits = resolve_limits(
            parsed,
            &name,
            prev_close,
            decimal,
            if date == latest_date {
                &quote
            } else {
                &Value::Null
            },
        );
        let (phase, label) = get_market_phase(now_secs(), &latest_date);
        let day = TrendDay {
            date: date.to_string(),
            points: td.points.clone(),
            pre_close: prev_close,
            grain: "1m",
        };
        return Ok(json!({
            "symbol": parsed.symbol,
            "code": parsed.code,
            "market": parsed.market,
            "name": name,
            "decimal": decimal,
            "refClose": prev_close,
            "preClose": prev_close,
            "limits": limits,
            "date": date,
            "phase": phase,
            "phaseLabel": label,
            "updatedAt": now_ms(),
            "days": [day.to_json()],
        }));
    }

    let name = first_name(
        &[Some(k5.name.as_str()), field_str(&quote, "name")],
        &parsed.code,
    );
    let groups = aggregate_5m_days(&k5.bars, get_limit_pct(parsed, &name).is_none());
    let Some(gi) = groups.iter().position(|g| g.date == date) else {
        return Err(ApiError::new(
            404,
            "该日期暂无分时数据（可能超出历史范围或当日停牌）",
        ));
    };
    if groups[gi].points.is_empty() {
        return Err(ApiError::new(
            404,
            "该日期暂无分时数据（可能超出历史范围或当日停牌）",
        ));
    }
    let target = &groups[gi];
    let mut prev_close = if gi > 0 {
        groups[gi - 1].last_price()
    } else {
        prev_close_before(&daily, date)
    };
    if !(prev_close.unwrap_or(0.0) > 0.0) {
        prev_close = target.first_price();
    }
    let prev_close = prev_close.unwrap_or(0.0);
    let latest_date = groups.last().unwrap().date.clone();
    let limits = resolve_limits(
        parsed,
        &name,
        prev_close,
        k5.decimal,
        if date == latest_date {
            &quote
        } else {
            &Value::Null
        },
    );
    let (phase, label) = get_market_phase(now_secs(), &latest_date);
    let day = TrendDay {
        date: date.to_string(),
        points: target.points.clone(),
        pre_close: prev_close,
        grain: "5m",
    };
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": name,
        "decimal": k5.decimal,
        "refClose": prev_close,
        "preClose": prev_close,
        "limits": limits,
        "date": date,
        "phase": phase,
        "phaseLabel": label,
        "updatedAt": now_ms(),
        "days": [day.to_json()],
    }))
}

async fn build_dates(parsed: &ParsedStock) -> ApiResult<Value> {
    let daily = fetch_raw_daily(parsed, 45).await?;
    let dates: Vec<Value> = daily
        .iter()
        .rev()
        .take(30)
        .map(|b| json!({ "date": b.time, "close": b.close }))
        .collect();
    Ok(json!({
        "symbol": parsed.symbol,
        "dates": dates,
    }))
}

// ---------- K 线 ----------

async fn build_kline(parsed: &ParsedStock, period: &str) -> ApiResult<Value> {
    if period == "1m" {
        let (bars, source) = fetch_1m_bars(parsed).await?;
        return Ok(json!({
            "symbol": parsed.symbol,
            "code": parsed.code,
            "market": parsed.market,
            "period": period,
            "source": source,
            "updatedAt": now_ms(),
            "bars": bars_to_value(&bars),
        }));
    }
    let (klt, lmt) = match period {
        "5m" => (5, 480),
        "30m" => (30, 480),
        "d" => (101, 500),
        "w" => (102, 400),
        _ => return Err(ApiError::new(400, "不支持的K线周期")),
    };
    let key = format!("k:{}:{period}", parsed.secid);
    let k = fetch_em_kline(parsed, klt, 1, lmt, Some((key.as_str(), 4000))).await?;
    Ok(json!({
        "symbol": parsed.symbol,
        "code": parsed.code,
        "market": parsed.market,
        "name": k.name,
        "decimal": k.decimal,
        "period": period,
        "source": "em",
        "updatedAt": now_ms(),
        "bars": bars_to_value(&k.bars),
    }))
}

// ---------- 指数快照 ----------

// (东方财富 secid, 代码, 市场, 默认名称, 新浪代码)
const INDEX_LIST: [(&str, &str, &str, &str, &str); 11] = [
    ("1.000001", "000001", "sh", "上证指数", "sh000001"),
    ("0.399001", "399001", "sz", "深证成指", "sz399001"),
    ("0.399006", "399006", "sz", "创业板指", "sz399006"),
    ("1.000300", "000300", "sh", "沪深300", "sh000300"),
    ("1.000688", "000688", "sh", "科创50", "sh000688"),
    ("0.899050", "899050", "bj", "北证50", "bj899050"),
    ("100.DJIA", "DJIA", "us", "道琼斯", "gb_$dji"),
    ("100.NDX", "NDX", "us", "纳斯达克", "gb_$ixic"),
    ("100.SPX", "SPX", "us", "标普500", "gb_$inx"),
    ("100.N225", "N225", "jp", "日经225", "znb_NKY"),
    ("100.KS11", "KS11", "kr", "韩国KOSPI", "znb_KOSPI"),
];

fn index_item(code: &str, market: &str, name: &str, price: f64, pct: f64, change: f64, date: &str) -> Value {
    json!({
        "symbol": format!("{market}{code}"),
        "code": code,
        "market": market,
        "name": name,
        "price": if price.is_finite() && price > 0.0 { json!(price) } else { Value::Null },
        "pct": if pct.is_finite() { json!(pct) } else { Value::Null },
        "change": if change.is_finite() { json!(change) } else { Value::Null },
        "date": date,
    })
}

fn is_date_str(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

/// 新浪指数行情（主数据源：A 股 / 美股 / 日经 / 韩国 KOSPI 一次取回）。
async fn fetch_indices_sina() -> ApiResult<Vec<Value>> {
    let list = INDEX_LIST
        .iter()
        .map(|x| x.4)
        .collect::<Vec<_>>()
        .join(",");
    let url = format!("https://hq.sinajs.cn/list={list}");
    let text = fetch_text(&url, Source::Sina).await?;
    let mut rows: HashMap<&str, Vec<&str>> = HashMap::new();
    for part in text.split(';') {
        let part = part.trim();
        let Some(rest) = part.strip_prefix("var hq_str_") else {
            continue;
        };
        let Some(eq) = rest.find("=\"") else {
            continue;
        };
        let key = &rest[..eq];
        let val = &rest[eq + 2..];
        let val = val.strip_suffix('"').unwrap_or(val);
        rows.insert(key, val.split(',').collect());
    }
    let mut items = Vec::with_capacity(INDEX_LIST.len());
    for (_, code, market, default_name, sina) in INDEX_LIST {
        let f: &[&str] = rows.get(sina).map(|v| v.as_slice()).unwrap_or(&[]);
        let num = |idx: usize| -> f64 {
            f.get(idx)
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(f64::NAN)
        };
        let (price, pct, change, date): (f64, f64, f64, String) =
            if matches!(market, "sh" | "sz" | "bj") {
                let cur = num(3);
                let prev = num(2);
                let chg = if prev > 0.0 && cur.is_finite() {
                    cur - prev
                } else {
                    f64::NAN
                };
                let p = if prev > 0.0 && chg.is_finite() {
                    chg / prev * 100.0
                } else {
                    f64::NAN
                };
                let d = f
                    .iter()
                    .find(|s| is_date_str(s.trim()))
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                (cur, p, chg, d)
            } else if market == "us" {
                let raw = f.get(3).map(|s| s.trim()).unwrap_or("");
                let d: String = raw.chars().take(10).collect();
                let d = if is_date_str(&d) { d } else { String::new() };
                (num(1), num(2), num(4), d)
            } else {
                let d = f
                    .get(6)
                    .map(|s| s.trim())
                    .filter(|s| is_date_str(s))
                    .unwrap_or("")
                    .to_string();
                (num(1), num(3), num(2), d)
            };
        items.push(index_item(code, market, default_name, price, pct, change, &date));
    }
    if items
        .iter()
        .all(|it| it.get("price").map(|v| v.is_null()).unwrap_or(true))
    {
        return Err(ApiError::new(502, "指数行情暂不可用，请稍后重试"));
    }
    Ok(items)
}

/// 东方财富指数行情（备用数据源）。
async fn fetch_indices_em() -> ApiResult<Vec<Value>> {
    let secids = INDEX_LIST
        .iter()
        .map(|x| x.0)
        .collect::<Vec<_>>()
        .join(",");
    let url = format!(
        "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f4,f12,f13,f14,f124&secids={secids}"
    );
    let json = fetch_json(&url, Source::Em).await?;
    let diff = json
        .get("data")
        .and_then(|d| d.get("diff"))
        .and_then(|v| v.as_array())
        .ok_or_else(|| ApiError::new(502, "指数行情暂不可用，请稍后重试"))?;
    let mut by_code: HashMap<&str, &Value> = HashMap::new();
    for d in diff {
        if let Some(code) = field_str(d, "f12") {
            by_code.insert(code, d);
        }
    }
    let mut items = Vec::with_capacity(INDEX_LIST.len());
    for (_, code, market, default_name, _) in INDEX_LIST {
        let d = by_code.get(code).copied();
        let t = d.map(|x| field_num(x, "f124")).unwrap_or(f64::NAN);
        let date = if t.is_finite() && t > 0.0 {
            beijing_clock(t as i64).0
        } else {
            String::new()
        };
        let price = d.map(|x| field_num(x, "f2")).unwrap_or(f64::NAN);
        let pct = d.map(|x| field_num(x, "f3")).unwrap_or(f64::NAN);
        let change = d.map(|x| field_num(x, "f4")).unwrap_or(f64::NAN);
        let name = d
            .and_then(|x| field_str(x, "f14"))
            .filter(|s| !s.is_empty())
            .unwrap_or(default_name);
        items.push(index_item(code, market, name, price, pct, change, &date));
    }
    if items
        .iter()
        .all(|it| it.get("price").map(|v| v.is_null()).unwrap_or(true))
    {
        return Err(ApiError::new(502, "指数行情暂不可用，请稍后重试"));
    }
    Ok(items)
}

/// 主要指数最新涨幅：优先新浪（稳定、一次取回全部），失败时回退东方财富；trading 表示 A 股是否处于连续交易时段。
async fn build_indices() -> ApiResult<Value> {
    cached("indices:snapshot:v1", 2000, || async {
        let items = match fetch_indices_sina().await {
            Ok(v) => v,
            Err(_) => fetch_indices_em().await?,
        };
        let mut data_date = String::new();
        for it in &items {
            let market = it.get("market").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(market, "sh" | "sz" | "bj") {
                continue;
            }
            if let Some(d) = it.get("date").and_then(|v| v.as_str()) {
                if d > data_date.as_str() {
                    data_date = d.to_string();
                }
            }
        }
        let (phase, label) = get_market_phase(now_secs(), &data_date);
        Ok(json!({
            "updatedAt": now_ms(),
            "date": data_date,
            "phase": phase,
            "phaseLabel": label,
            "trading": phase == "trading",
            "items": items,
        }))
    })
    .await
}

// ---------- 命令入口 ----------

fn api_path(url: &str) -> &str {
    let mut rest = url;
    if let Some(idx) = rest.find("://") {
        let after = &rest[idx + 3..];
        rest = match after.find('/') {
            Some(i) => &after[i..],
            None => "",
        };
    }
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    &rest[..end]
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push((hi * 16 + lo) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn query_str<'a>(params: &'a HashMap<String, String>, key: &str) -> &'a str {
    params.get(key).map(String::as_str).unwrap_or("")
}

async fn route(url: &str) -> ApiResult<Value> {
    let path = api_path(url);
    if path == "/api/indices" {
        return build_indices().await;
    }
    if !matches!(path, "/api/intraday" | "/api/dates" | "/api/kline") {
        return Err(ApiError::new(404, "接口不存在"));
    }
    let query = url
        .split_once('?')
        .map(|(_, q)| q.split('#').next().unwrap_or(""))
        .unwrap_or("");
    let params = parse_query(query);
    let parsed = parse_stock_code(query_str(&params, "code"))
        .ok_or_else(|| ApiError::new(400, "股票代码格式不正确，请输入 6 位代码，如 600519"))?;
    match path {
        "/api/intraday" => {
            let date = query_str(&params, "date");
            let range = query_str(&params, "range");
            if !date.is_empty() {
                build_history(&parsed, date).await
            } else if range == "5d" {
                build_range5(&parsed).await
            } else if range == "10d" {
                build_range10(&parsed).await
            } else if range.is_empty() || range == "1d" {
                build_today(&parsed).await
            } else {
                Err(ApiError::new(400, "不支持的分时范围"))
            }
        }
        "/api/dates" => build_dates(&parsed).await,
        _ => {
            let period = query_str(&params, "period");
            let period = if period.is_empty() { "d" } else { period };
            build_kline(&parsed, period).await
        }
    }
}

/// 前端 `api_get` 命令：返回 `{ ok, status, data | error }` 信封，避免依赖 HTTP 服务。
pub async fn handle_api_get(url: &str) -> Value {
    match route(url).await {
        Ok(data) => json!({ "ok": true, "status": 200, "data": data }),
        Err(err) => json!({ "ok": false, "status": err.status, "error": err.message }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tencent_minute_and_skips_after_hours() {
        let parsed = parse_stock_code("600519").unwrap();
        let mut qt = vec![serde_json::json!(""); 10];
        qt[1] = serde_json::json!("贵州茅台");
        qt[4] = serde_json::json!("10.00");
        let node = serde_json::json!({
            "qt": { "sh600519": qt },
            "data": {
                "date": "20261221",
                "data": [
                    "0930 10.10 100 101000.00",
                    "0931 10.20 250 254500.00",
                    "1300 10.20 250 254500.00",
                    "1301 10.30 260 265000.00",
                    "1500 10.25 290 295750.00",
                    "1501 10.25 290 295750.00"
                ]
            }
        });
        let d = parse_tencent_minute(&parsed, &node).unwrap();
        assert_eq!(d.name, "贵州茅台");
        assert_eq!(d.pre_close, 10.0);
        assert_eq!(d.decimal, 2);
        let points = &d.days[0].points;
        assert_eq!(points.len(), 4);
        let times: Vec<&str> = points
            .iter()
            .map(|p| p[0].as_str().unwrap())
            .collect();
        assert_eq!(times, ["09:30", "09:31", "13:01", "15:00"]);
        let vols: Vec<f64> = points.iter().map(|p| p[3].as_f64().unwrap()).collect();
        assert_eq!(vols, [100.0, 150.0, 10.0, 30.0]);
        let avgs: Vec<f64> = points.iter().map(|p| p[2].as_f64().unwrap()).collect();
        assert!((avgs[0] - 10.1).abs() < 1e-9);
        assert!((avgs[1] - 10.18).abs() < 1e-9);
        assert!(d.days[0].grain == "1m");
    }

    #[test]
    fn parses_stock_codes_like_the_frontend_contract() {
        let checks = [
            ("600519", "sh", "sh600519", "1.600519"),
            ("000001", "sz", "sz000001", "0.000001"),
            ("300750", "sz", "sz300750", "0.300750"),
            ("688981", "sh", "sh688981", "1.688981"),
            ("510300", "sh", "sh510300", "1.510300"),
            ("159915", "sz", "sz159915", "0.159915"),
            ("920002", "bj", "bj920002", "0.920002"),
            ("830799", "bj", "bj830799", "0.830799"),
            ("sh000001", "sh", "sh000001", "1.000001"),
            ("510300.SH", "sh", "sh510300", "1.510300"),
            ("SZ.000001", "sz", "sz000001", "0.000001"),
            (" bj920002 ", "bj", "bj920002", "0.920002"),
        ];
        for (input, market, symbol, secid) in checks {
            let parsed = parse_stock_code(input).unwrap();
            assert_eq!(parsed.market, market, "{input}");
            assert_eq!(parsed.symbol, symbol, "{input}");
            assert_eq!(parsed.secid, secid, "{input}");
        }
        for bad in ["", "abc", "12345", "1234567", "sh600519.sz", "700000"] {
            assert!(parse_stock_code(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn limit_pct_and_prices_cover_all_markets() {
        let parsed = |code: &str| parse_stock_code(code).unwrap();
        assert_eq!(get_limit_pct(&parsed("600519"), "贵州茅台"), Some(10));
        assert_eq!(get_limit_pct(&parsed("600519"), "*ST测试"), Some(5));
        assert_eq!(get_limit_pct(&parsed("300750"), "宁德时代"), Some(20));
        assert_eq!(get_limit_pct(&parsed("688981"), "中芯国际"), Some(20));
        assert_eq!(get_limit_pct(&parsed("920002"), "万达轴承"), Some(30));
        assert_eq!(get_limit_pct(&parsed("510300"), "沪深300ETF"), Some(10));
        assert_eq!(get_limit_pct(&parsed("sh000001"), "上证指数"), None);
        assert_eq!(get_limit_pct(&parsed("399001"), "深证成指"), None);
        assert_eq!(
            price_limits_from_pct(10.0, 2, Some(10)),
            json!({"upper": 11.0, "lower": 9.0, "pct": 10})
        );
        assert_eq!(
            price_limits_from_pct(4.069, 3, Some(10)),
            json!({"upper": 4.476, "lower": 3.662, "pct": 10})
        );
        assert_eq!(price_limits_from_pct(10.0, 2, None), Value::Null);
        assert_eq!(price_limits_from_pct(0.0, 2, Some(10)), Value::Null);
    }

    #[test]
    fn market_phase_handles_sessions_weekends_and_stale_dates() {
        let phase = |sec: i64, date: &str| get_market_phase(sec, date);
        assert_eq!(phase(1797552000, "2026-12-18"), ("pre", "未开盘"));
        assert_eq!(phase(1797556800, "2026-12-18"), ("auction", "集合竞价"));
        assert_eq!(phase(1797557400, "2026-12-18"), ("trading", "交易中"));
        assert_eq!(phase(1797564600, "2026-12-18"), ("trading", "交易中"));
        assert_eq!(phase(1797564660, "2026-12-18"), ("break", "午间休市"));
        assert_eq!(phase(1797570000, "2026-12-18"), ("trading", "交易中"));
        assert_eq!(phase(1797577200, "2026-12-18"), ("trading", "交易中"));
        assert_eq!(phase(1797577260, "2026-12-18"), ("closed", "已收盘"));
        assert_eq!(phase(1797645600, ""), ("closed", "休市"));
        assert_eq!(phase(1797559200, "2026-12-17"), ("closed", "休市"));
        assert_eq!(phase(1797556800, "2026-12-17"), ("auction", "集合竞价"));
        assert_eq!(phase(1797552000, "2026-12-17"), ("pre", "未开盘"));
    }
}
