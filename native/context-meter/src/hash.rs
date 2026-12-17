use serde_json::Value;

use crate::MeterError;

/// Hash ordered UTF-8 parts independently; never retain a session or prior digest.
pub(crate) fn hash_parts(input: &Value) -> Result<String, MeterError> {
    let object = input.as_object().ok_or("hash input must be an object")?;
    if object.len() != 2 || object.get("op").and_then(Value::as_str) != Some("blake3") {
        return Err("hash input accepts only op=blake3 and parts".into());
    }
    let parts = object
        .get("parts")
        .and_then(Value::as_array)
        .ok_or("hash parts must be an array of strings")?;
    let mut hasher = blake3::Hasher::new();
    for part in parts {
        hasher.update(
            part.as_str()
                .ok_or("hash parts must be an array of strings")?
                .as_bytes(),
        );
    }
    Ok(hasher.finalize().to_hex().to_string())
}
