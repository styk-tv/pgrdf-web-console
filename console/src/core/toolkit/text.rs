//! The tools' plain-text forms: three lines, then a plain aligned body. Ported from
//! pgrdf-mcp's renderer so a person reads the same text whichever server answers.

use serde_json::Value;

/// Cut or padded to exactly `n` characters, on the right.
pub fn pad(s: &str, n: usize) -> String {
    let len = s.chars().count();
    if len >= n {
        s.chars().take(n).collect()
    } else {
        format!("{s}{}", " ".repeat(n - len))
    }
}

/// Padded to at least `n` characters, on the left. Never cut.
pub fn rpad(s: &str, n: usize) -> String {
    let len = s.chars().count();
    if len >= n {
        s.to_string()
    } else {
        format!("{}{s}", " ".repeat(n - len))
    }
}

/// A key in a 14-character column, then its value.
#[allow(non_snake_case)]
pub fn L(k: &str, v: &str) -> String {
    format!("{}{v}", pad(k, 14))
}

/// A number as `toLocaleString('en-US')` writes it: thousands separated, at most three decimals.
pub fn num_f(n: f64) -> String {
    if !n.is_finite() {
        return if n.is_nan() {
            "NaN".into()
        } else if n > 0.0 {
            "∞".into()
        } else {
            "-∞".into()
        };
    }
    let neg = n < 0.0;
    let rounded = (n.abs() * 1000.0).round() / 1000.0;
    let whole = rounded.trunc() as u128;
    let frac = ((rounded - rounded.trunc()) * 1000.0).round() as u32;
    let digits = whole.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if frac > 0 {
        let f = format!("{frac:03}");
        out.push('.');
        out.push_str(f.trim_end_matches('0'));
    }
    if neg && (whole > 0 || frac > 0) {
        format!("-{out}")
    } else {
        out
    }
}

/// A JSON value as JS's `Number(v).toLocaleString('en-US')` would write it.
pub fn num(v: &Value) -> String {
    num_f(as_number(v))
}

/// JS `Number(v)` for the values the engine sends: numbers, numeric strings, null (0), booleans.
pub fn as_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        _ => f64::NAN,
    }
}

/// JS `String(v)` for a JSON value.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.fract() == 0.0 && f.abs() < 1e21 {
                format!("{}", f as i128)
            } else {
                n.to_string()
            }
        }
        Value::Array(a) => a
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    js_string(x)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// A plain table whose column widths come from the cells. `cols`: (header, 'l'|'r').
/// Returns the header line and one line per row.
pub fn table(cols: &[(&str, char)], rows: &[Vec<String>]) -> Vec<String> {
    let widths: Vec<usize> = cols
        .iter()
        .enumerate()
        .map(|(i, (h, _))| {
            rows.iter()
                .map(|r| r.get(i).map_or(0, |c| c.chars().count()))
                .max()
                .unwrap_or(0)
                .max(h.chars().count())
        })
        .collect();
    let line = |r: &[String]| {
        r.iter()
            .enumerate()
            .map(|(i, v)| {
                if cols[i].1 == 'r' {
                    rpad(v, widths[i])
                } else {
                    pad(v, widths[i])
                }
            })
            .collect::<Vec<_>>()
            .join("  ")
            .trim_end()
            .to_string()
    };
    let header: Vec<String> = cols.iter().map(|(h, _)| h.to_string()).collect();
    std::iter::once(line(&header))
        .chain(rows.iter().map(|r| line(r)))
        .collect()
}

/// `urn:` taken off the front, as the tables show graph names.
pub fn short_iri(iri: &str) -> String {
    iri.strip_prefix("urn:").unwrap_or(iri).to_string()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn numbers_are_written_as_en_us_writes_them() {
        assert_eq!(num(&json!(0)), "0");
        assert_eq!(num(&json!(999)), "999");
        assert_eq!(num(&json!(64166695)), "64,166,695");
        assert_eq!(num(&json!("1200")), "1,200");
        assert_eq!(num(&json!(1.23456)), "1.235");
        assert_eq!(num(&json!(-4500)), "-4,500");
        assert_eq!(num(&Value::Null), "0");
        assert_eq!(num(&json!("x")), "NaN");
    }

    #[test]
    fn pad_cuts_or_fills_and_rpad_only_fills() {
        assert_eq!(pad("abc", 5), "abc  ");
        assert_eq!(pad("abcdef", 3), "abc");
        assert_eq!(rpad("7", 3), "  7");
        assert_eq!(rpad("1234", 3), "1234");
        assert_eq!(L("STATUS", "ok"), "STATUS        ok");
    }

    #[test]
    fn a_table_sizes_its_columns_from_the_cells() {
        let t = table(
            &[("ID", 'l'), ("COUNT", 'r')],
            &[
                vec!["7".into(), "1,200".into()],
                vec!["123".into(), "5".into()],
            ],
        );
        assert_eq!(t, vec!["ID   COUNT", "7    1,200", "123      5"]);
    }
}
