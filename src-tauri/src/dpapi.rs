//! Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`) encryption helpers
//! matching Electron `safeStorage` behavior on Windows.

#[cfg(windows)]
use std::ptr;

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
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
