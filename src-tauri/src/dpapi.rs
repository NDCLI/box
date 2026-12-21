//! Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`) encryption helpers
//! and Electron/Chromium `safeStorage` (`v10` AES-256-GCM + `Local State`) decryption.

use std::path::Path;
#[cfg(windows)]
use std::ptr;

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        BCryptCloseAlgorithmProvider, BCryptDecrypt, BCryptDestroyKey, BCryptGenerateSymmetricKey,
        BCryptOpenAlgorithmProvider, BCryptSetProperty, CryptProtectData, CryptUnprotectData,
        BCRYPT_AES_ALGORITHM, BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO,
        BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION, BCRYPT_CHAINING_MODE,
        BCRYPT_CHAIN_MODE_GCM, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

/// Returns whether OS-backed DPAPI encryption is available on this platform.
pub fn is_encryption_available() -> bool {
    cfg!(windows)
}

/// Encrypts arbitrary bytes with Windows DPAPI (`CryptProtectData`) scoped to the current user.
#[cfg(windows)]
pub fn encrypt_bytes(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plaintext.len())
            .map_err(|_| "DPAPI plaintext exceeds u32 maximum length".to_string())?,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: `data_in` points to valid memory for the duration of the call, optional parameters
    // are null, and `data_out.pbData` (when allocated by Windows) is freed with `LocalFree`.
    let ok = unsafe {
        CryptProtectData(
            &data_in,
            ptr::null(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };

    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("CryptProtectData failed: {err}"));
    }

    let result = if data_out.cbData == 0 || data_out.pbData.is_null() {
        Vec::new()
    } else {
        // SAFETY: Windows reported success and populated `pbData` with `cbData` bytes.
        unsafe { std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec() }
    };

    if !data_out.pbData.is_null() {
        // SAFETY: `CryptProtectData` allocates output buffer with `LocalAlloc`.
        unsafe {
            LocalFree(data_out.pbData as _);
        }
    }

    Ok(result)
}

#[cfg(not(windows))]
pub fn encrypt_bytes(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("DPAPI is only supported on Windows".to_string())
}

/// Decrypts DPAPI ciphertext bytes with `CryptUnprotectData` scoped to the current user.
#[cfg(windows)]
pub fn decrypt_bytes(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    if ciphertext.is_empty() {
        return Err("DPAPI ciphertext cannot be empty".to_string());
    }

    let data_in = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(ciphertext.len())
            .map_err(|_| "DPAPI ciphertext exceeds u32 maximum length".to_string())?,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: `data_in` points to valid memory for the duration of the call, optional parameters
    // are null, and `data_out.pbData` (when allocated by Windows) is freed with `LocalFree`.
    let ok = unsafe {
        CryptUnprotectData(
            &data_in,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };

    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("CryptUnprotectData failed: {err}"));
    }

    let result = if data_out.cbData == 0 || data_out.pbData.is_null() {
        Vec::new()
    } else {
        // SAFETY: Windows reported success and populated `pbData` with `cbData` bytes.
        unsafe { std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec() }
    };

    if !data_out.pbData.is_null() {
        // SAFETY: `CryptUnprotectData` allocates output buffer with `LocalAlloc`.
        unsafe {
            LocalFree(data_out.pbData as _);
        }
    }

    Ok(result)
}

#[cfg(not(windows))]
pub fn decrypt_bytes(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("DPAPI is only supported on Windows".to_string())
}

/// Convenience helper: encrypts a UTF-8 string using DPAPI.
pub fn encrypt_string(plaintext: &str) -> Result<Vec<u8>, String> {
    encrypt_bytes(plaintext.as_bytes())
}

/// Convenience helper: decrypts DPAPI ciphertext back into a UTF-8 string.
pub fn decrypt_string(ciphertext: &[u8]) -> Result<String, String> {
    let bytes = decrypt_bytes(ciphertext)?;
    String::from_utf8(bytes).map_err(|err| format!("Decrypted DPAPI payload is not UTF-8: {err}"))
}

/// Decrypts either raw Windows DPAPI ciphertext OR Electron/Chromium `safeStorage` `v10`
/// AES-256-GCM ciphertext whose master key is stored in `<data_dir>/Local State` under
/// `os_crypt.encrypted_key`.
pub fn decrypt_string_from_dir(ciphertext: &[u8], data_dir: &Path) -> Result<String, String> {
    if ciphertext.starts_with(b"v10") {
        let bytes = decrypt_electron_v10(ciphertext, data_dir)?;
        return String::from_utf8(bytes)
            .map_err(|err| format!("Decrypted Electron safeStorage payload is not UTF-8: {err}"));
    }
    decrypt_string(ciphertext)
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for byte in input.bytes() {
        let val = match byte {
            b'A'..=b'Z' => (byte - b'A') as u32,
            b'a'..=b'z' => (byte - b'a' + 26) as u32,
            b'0'..=b'9' => (byte - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return Err("Invalid base64 character in Local State encrypted_key".to_string()),
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

#[cfg(windows)]
fn decrypt_electron_v10(blob: &[u8], data_dir: &Path) -> Result<Vec<u8>, String> {
    const PREFIX_LEN: usize = 3; // "v10"
    const NONCE_LEN: usize = 12;
    const TAG_LEN: usize = 16;

    if blob.len() < PREFIX_LEN + NONCE_LEN + TAG_LEN || !blob.starts_with(b"v10") {
        return Err("Invalid Electron v10 ciphertext layout".to_string());
    }

    let local_state_path = data_dir.join("Local State");
    let local_state_raw = std::fs::read_to_string(&local_state_path)
        .map_err(|err| format!("Failed to read Electron Local State: {err}"))?;
    let local_state: serde_json::Value = serde_json::from_str(&local_state_raw)
        .map_err(|err| format!("Invalid Electron Local State JSON: {err}"))?;
    let encrypted_key_b64 = local_state
        .get("os_crypt")
        .and_then(|v| v.get("encrypted_key"))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Missing os_crypt.encrypted_key in Local State".to_string())?;

    let encrypted_key = base64_decode(encrypted_key_b64)?;
    let dpapi_key = encrypted_key
        .strip_prefix(b"DPAPI")
        .ok_or_else(|| "Electron os_crypt.encrypted_key is missing DPAPI prefix".to_string())?;
    let aes_key = decrypt_bytes(dpapi_key)?;

    let nonce = &blob[PREFIX_LEN..PREFIX_LEN + NONCE_LEN];
    let ct_and_tag = &blob[PREFIX_LEN + NONCE_LEN..];
    let ct_len = ct_and_tag.len() - TAG_LEN;
    let ciphertext = &ct_and_tag[..ct_len];
    let tag = &ct_and_tag[ct_len..];

    decrypt_aes_256_gcm(&aes_key, nonce, ciphertext, tag)
}

#[cfg(not(windows))]
fn decrypt_electron_v10(_blob: &[u8], _data_dir: &Path) -> Result<Vec<u8>, String> {
    Err("Electron v10 DPAPI decryption is only supported on Windows".to_string())
}

#[cfg(windows)]
fn decrypt_aes_256_gcm(
    key: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
    tag: &[u8],
) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err(format!("Expected 32-byte AES-256 key, got {}", key.len()));
    }

    let mut alg_handle = ptr::null_mut();
    // SAFETY: Standard CNG call; handle is closed via `BCryptCloseAlgorithmProvider` before return.
    let status = unsafe { BCryptOpenAlgorithmProvider(&mut alg_handle, BCRYPT_AES_ALGORITHM, ptr::null(), 0) };
    if status < 0 {
        return Err(format!("BCryptOpenAlgorithmProvider failed: 0x{:08x}", status as u32));
    }

    struct AlgGuard(*mut core::ffi::c_void);
    impl Drop for AlgGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    BCryptCloseAlgorithmProvider(self.0, 0);
                }
            }
        }
    }
    let _alg_guard = AlgGuard(alg_handle);

    // BCRYPT_CHAIN_MODE_GCM is a null-terminated UTF-16 string pointer.
    let gcm_mode_bytes = unsafe {
        let mut len = 0usize;
        while *BCRYPT_CHAIN_MODE_GCM.add(len) != 0 {
            len += 1;
        }
        std::slice::from_raw_parts(BCRYPT_CHAIN_MODE_GCM as *const u8, (len + 1) * 2)
    };
    let status = unsafe {
        BCryptSetProperty(
            alg_handle,
            BCRYPT_CHAINING_MODE,
            gcm_mode_bytes.as_ptr() as *mut u8,
            gcm_mode_bytes.len() as u32,
            0,
        )
    };
    if status < 0 {
        return Err(format!("BCryptSetProperty(GCM) failed: 0x{:08x}", status as u32));
    }

    let mut key_handle = ptr::null_mut();
    let status = unsafe {
        BCryptGenerateSymmetricKey(
            alg_handle,
            &mut key_handle,
            ptr::null_mut(),
            0,
            key.as_ptr() as *mut u8,
            key.len() as u32,
            0,
        )
    };
    if status < 0 {
        return Err(format!("BCryptGenerateSymmetricKey failed: 0x{:08x}", status as u32));
    }

    struct KeyGuard(*mut core::ffi::c_void);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    BCryptDestroyKey(self.0);
                }
            }
        }
    }
    let _key_guard = KeyGuard(key_handle);

    let mut auth_info = BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO {
        cbSize: std::mem::size_of::<BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO>() as u32,
        dwInfoVersion: BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION,
        pbNonce: nonce.as_ptr() as *mut u8,
        cbNonce: nonce.len() as u32,
        pbAuthData: ptr::null_mut(),
        cbAuthData: 0,
        pbTag: tag.as_ptr() as *mut u8,
        cbTag: tag.len() as u32,
        pbMacContext: ptr::null_mut(),
        cbMacContext: 0,
        cbAAD: 0,
        cbData: 0,
        dwFlags: 0,
    };

    let mut plaintext = vec![0u8; ciphertext.len()];
    let mut output_len = 0u32;
    let status = unsafe {
        BCryptDecrypt(
            key_handle,
            ciphertext.as_ptr() as *mut u8,
            ciphertext.len() as u32,
            &mut auth_info as *mut _ as *mut core::ffi::c_void,
            ptr::null_mut(),
            0,
            plaintext.as_mut_ptr(),
            plaintext.len() as u32,
            &mut output_len,
            0,
        )
    };
    if status < 0 {
        return Err(format!("BCryptDecrypt(AES-GCM) failed: 0x{:08x}", status as u32));
    }
    plaintext.truncate(output_len as usize);
    Ok(plaintext)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_string_and_bytes() {
        assert!(is_encryption_available());

        let sample = r#"{"https://app.cvat.ai":"pat_secret_123","note":"Kiểm tra mã hóa DPAPI"}"#;
        let encrypted = encrypt_string(sample).expect("DPAPI encrypt_string should succeed");
        assert!(!encrypted.is_empty());
        assert_ne!(encrypted.as_slice(), sample.as_bytes());

        let decrypted = decrypt_string(&encrypted).expect("DPAPI decrypt_string should succeed");
        assert_eq!(decrypted, sample);
    }

    #[test]
    fn dpapi_roundtrip_empty_slice() {
        let encrypted = encrypt_bytes(&[]).expect("DPAPI encrypt_bytes(&[]) should succeed");
        assert!(!encrypted.is_empty());

        let decrypted = decrypt_bytes(&encrypted).expect("DPAPI decrypt_bytes should succeed");
        assert!(decrypted.is_empty());
    }

    #[test]
    fn dpapi_rejects_invalid_ciphertext() {
        assert!(decrypt_bytes(&[]).is_err());
        assert!(decrypt_bytes(&[0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x11]).is_err());
    }
}
