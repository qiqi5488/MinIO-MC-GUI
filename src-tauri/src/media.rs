//! Image processing links (the storage vendor's "媒体处理"): the server resizes, crops, converts or watermarks an
//! image when query parameters such as `w=200&fmt=webp` are added to its URL. In a presigned link every query
//! parameter is covered by the signature, so the parameters cannot simply be appended; this re-signs the presigned
//! URL that `mc share download` made, with the extra parameters included (AWS Signature Version 4, query form).

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tauri::Url;

/// Re-signs `presigned` with `extra` query parameters added. `access_key` must be the key the link was made with.
/// With `now` (an `X-Amz-Date` value such as 20261201T080000Z), the link is also re-dated, so its `X-Amz-Expires`
/// counts from the moment it is re-signed instead of from when mc made it.
pub fn resign(
    presigned: &str,
    extra: &[(String, String)],
    access_key: &str,
    secret_key: &str,
    now: Option<&str>,
) -> Result<String, String> {
    let url = Url::parse(presigned).map_err(|e| format!("链接格式不对：{e}"))?;
    let host = match (url.host_str(), url.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_owned(),
        _ => return Err("链接里没有服务器地址".into()),
    };
    let mut params: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(name, _)| name != "X-Amz-Signature")
        .map(|(name, value)| (name.into_owned(), value.into_owned()))
        .collect();
    let get = |name: &str| params.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    if get("X-Amz-Algorithm").as_deref() != Some("AWS4-HMAC-SHA256") {
        return Err("不是 AWS Signature V4 预签名链接".into());
    }
    if get("X-Amz-SignedHeaders").as_deref() != Some("host") {
        return Err("链接签名了 host 以外的请求头，无法重新签名".into());
    }
    let credential = get("X-Amz-Credential").ok_or("链接里没有 X-Amz-Credential")?;
    let mut amz_date = get("X-Amz-Date").ok_or("链接里没有 X-Amz-Date")?;
    // key/date/region/service/aws4_request, taken from the right: an access key may itself contain '/'.
    let mut parts = credential.rsplitn(5, '/');
    let (Some("aws4_request"), Some(service), Some(region), Some(_), Some(key)) =
        (parts.next(), parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("X-Amz-Credential 格式不对".into());
    };
    if key != access_key {
        return Err("链接不是用这个连接的 Access Key 生成的".into());
    }
    if let Some(now) = now {
        amz_date = now.to_owned();
    }
    let date = amz_date.get(..8).filter(|d| d.bytes().all(|b| b.is_ascii_digit())).ok_or("X-Amz-Date 格式不对")?.to_owned();
    let (service, region) = (service.to_owned(), region.to_owned());
    for (name, value) in params.iter_mut() {
        match name.as_str() {
            "X-Amz-Date" => *value = amz_date.clone(),
            "X-Amz-Credential" => *value = format!("{key}/{date}/{region}/{service}/aws4_request"),
            _ => {}
        }
    }

    params.extend(extra.iter().cloned());
    let mut encoded: Vec<(String, String)> = params.iter().map(|(k, v)| (uri_encode(k, true), uri_encode(v, true))).collect();
    encoded.sort();
    let query = encoded.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let path = canonical_path(url.path());
    let canonical_request = format!("GET\n{path}\n{query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{date}/{region}/{service}/aws4_request\n{}",
        hex(&Sha256::digest(canonical_request.as_bytes()))
    );
    let mut signing_key = hmac(format!("AWS4{secret_key}").as_bytes(), date.as_bytes());
    for part in [region.as_str(), service.as_str(), "aws4_request"] {
        signing_key = hmac(&signing_key, part.as_bytes());
    }
    let signature = hex(&hmac(&signing_key, string_to_sign.as_bytes()));
    Ok(format!("{}://{host}{path}?{query}&X-Amz-Signature={signature}", url.scheme()))
}

/// The current UTC time as an `X-Amz-Date` value (YYYYMMDDTHHMMSSZ).
pub fn amz_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    amz_date(secs)
}

/// `secs` since the Unix epoch as YYYYMMDDTHHMMSSZ (UTC), using the days-to-civil-date algorithm by Howard Hinnant.
fn amz_date(secs: u64) -> String {
    let (days, rest) = ((secs / 86_400) as i64, secs % 86_400);
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}{month:02}{day:02}T{:02}{:02}{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// Percent-encodes everything except the unreserved characters, as Signature V4 requires.
fn uri_encode(text: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            b'/' if !encode_slash => out.push('/'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The URL path with each segment decoded and encoded again, so it is encoded exactly once and canonically.
fn canonical_path(path: &str) -> String {
    if path.is_empty() {
        return "/".into();
    }
    path.split('/')
        .map(|segment| uri_encode(&percent_encoding::percent_decode_str(segment).decode_utf8_lossy(), true))
        .collect::<Vec<_>>()
        .join("/")
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AKIAIOSFODNN7EXAMPLE";
    const SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const EXAMPLE: &str = "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256\
        &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z\
        &X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=placeholder";

    #[test]
    fn reproduces_the_aws_documentation_example() {
        // Example from "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)" in the S3 docs.
        let signed = resign(EXAMPLE, &[], KEY, SECRET, None).unwrap();
        assert!(signed.ends_with("&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"), "{signed}");
    }

    #[test]
    fn signs_the_extra_parameters_in_canonical_order() {
        let extra = [("w".to_string(), "200".to_string()), ("txt".to_string(), "b64:5rC05Y2w".to_string())];
        let signed = resign(EXAMPLE, &extra, KEY, SECRET, None).unwrap();
        assert!(signed.contains("&txt=b64%3A5rC05Y2w&w=200&X-Amz-Signature="), "{signed}");
        assert!(!signed.ends_with("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"));
    }

    #[test]
    fn keeps_non_ascii_paths_encoded_once() {
        let url = EXAMPLE.replace("/test.txt", "/%E6%B4%BB%E5%8A%A8/%E5%B0%81%E9%9D%A2.jpg");
        let signed = resign(&url, &[], KEY, SECRET, None).unwrap();
        assert!(signed.starts_with("https://examplebucket.s3.amazonaws.com/%E6%B4%BB%E5%8A%A8/%E5%B0%81%E9%9D%A2.jpg?"), "{signed}");
    }

    #[test]
    fn refuses_a_link_made_with_another_key() {
        assert!(resign(EXAMPLE, &[], "SOMEONEELSE", SECRET, None).is_err());
    }

    #[test]
    fn accepts_access_keys_that_contain_a_slash() {
        let url = EXAMPLE.replace("AKIAIOSFODNN7EXAMPLE%2F", "team%2Falice%2F");
        let signed = resign(&url, &[], "team/alice", SECRET, None).unwrap();
        assert!(signed.contains("X-Amz-Credential=team%2Falice%2F20130524%2Fus-east-1%2Fs3%2Faws4_request"), "{signed}");
    }

    #[test]
    fn re_dates_the_link_when_given_the_current_time() {
        let signed = resign(EXAMPLE, &[], KEY, SECRET, Some("20261201T080000Z")).unwrap();
        assert!(signed.contains("X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request"), "{signed}");
        assert!(signed.contains("X-Amz-Date=20261201T080000Z"), "{signed}");
        assert!(!signed.ends_with("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"));
    }

    #[test]
    fn formats_utc_dates() {
        // expected values from `date -u -d @<secs> +%Y%m%dT%H%M%SZ`
        assert_eq!(amz_date(1_369_353_600), "20130524T000000Z");
        assert_eq!(amz_date(1_798_794_245), "20270101T090405Z");
        assert_eq!(amz_date(951_782_400), "20000229T000000Z");
        assert_eq!(amz_date(4_107_542_399), "21000228T235959Z");
    }
}
