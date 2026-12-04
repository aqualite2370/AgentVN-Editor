const OFFICIAL_HOST: &str = "agentvn.space";
const OFFICIAL_RELEASES_PATH: &str = "/api/releases";

fn download_url(asset_id: u32, fallback: bool) -> Result<String, String> {
    if !(1..=i32::MAX as u32).contains(&asset_id) {
        return Err("无效的下载项目".into());
    }
    let channel = if fallback { "external" } else { "start" };
    Ok(format!("https://{OFFICIAL_HOST}/download/{channel}/{asset_id}"))
}

#[tauri::command]
pub async fn read_official_editor_releases() -> Result<String, String> {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(windows::read_releases)
            .await
            .map_err(|_| "官网下载目录暂不可用".to_owned())?;
    }
    #[cfg(not(windows))]
    Err("此平台没有桌面更新通道".into())
}

#[tauri::command]
pub fn open_official_editor_download(asset_id: u32, fallback: bool) -> Result<(), String> {
    let url = download_url(asset_id, fallback)?;
    #[cfg(windows)]
    return windows::open_download(&url);
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("此平台没有桌面更新通道".into())
    }
}

#[cfg(windows)]
mod windows {
    use super::{OFFICIAL_HOST, OFFICIAL_RELEASES_PATH};
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Networking::WinHttp::*;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    const MAX_RELEASE_BYTES: usize = 1024 * 1024;
    const REQUEST_TIMEOUT: Duration = Duration::from_millis(4000);
    const UNAVAILABLE: &str = "官网下载目录暂不可用";

    struct InternetHandle(*mut c_void);
    impl InternetHandle {
        fn new(raw: *mut c_void) -> Result<Self, String> {
            if raw.is_null() { Err(UNAVAILABLE.into()) } else { Ok(Self(raw)) }
        }
    }

    impl Drop for InternetHandle {
        fn drop(&mut self) {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn checked(success: i32) -> Result<(), String> {
        if success == 0 { Err(UNAVAILABLE.into()) } else { Ok(()) }
    }

    pub(super) fn read_releases() -> Result<String, String> {
        let started = Instant::now();
        let session = InternetHandle::new(unsafe {
            WinHttpOpen(wide("AgentVN Editor").as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, null(), null(), 0)
        })?;
        checked(unsafe { WinHttpSetTimeouts(session.0, 1100, 1100, 1100, 1100) })?;
        let connection = InternetHandle::new(unsafe {
            WinHttpConnect(session.0, wide(OFFICIAL_HOST).as_ptr(), 443, 0)
        })?;
        let request = InternetHandle::new(unsafe {
            WinHttpOpenRequest(connection.0, wide("GET").as_ptr(), wide(OFFICIAL_RELEASES_PATH).as_ptr(),
                null(), null(), null(), WINHTTP_FLAG_SECURE)
        })?;
        let redirect_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
        checked(unsafe {
            WinHttpSetOption(request.0, WINHTTP_OPTION_REDIRECT_POLICY,
                (&redirect_policy as *const u32).cast(), std::mem::size_of::<u32>() as u32)
        })?;
        checked(unsafe {
            WinHttpSendRequest(request.0, wide("Accept: application/json\r\nCache-Control: no-cache\r\n").as_ptr(),
                u32::MAX, null(), 0, 0, 0)
        })?;
        checked(unsafe { WinHttpReceiveResponse(request.0, null_mut()) })?;
        let mut status = 0_u32;
        let mut status_size = std::mem::size_of::<u32>() as u32;
        checked(unsafe {
            WinHttpQueryHeaders(request.0, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(), (&mut status as *mut u32).cast(), &mut status_size, null_mut())
        })?;
        if status != 200 {
            return Err(UNAVAILABLE.into());
        }
        let mut body = Vec::new();
        let mut buffer = [0_u8; 8192];
        loop {
            if started.elapsed() >= REQUEST_TIMEOUT {
                return Err(UNAVAILABLE.into());
            }
            let mut bytes = 0_u32;
            checked(unsafe {
                WinHttpReadData(request.0, buffer.as_mut_ptr().cast(), buffer.len() as u32, &mut bytes)
            })?;
            if bytes == 0 {
                break;
            }
            if body.len() + bytes as usize > MAX_RELEASE_BYTES {
                return Err(UNAVAILABLE.into());
            }
            body.extend_from_slice(&buffer[..bytes as usize]);
        }
        String::from_utf8(body).map_err(|_| UNAVAILABLE.into())
    }

    pub(super) fn open_download(url: &str) -> Result<(), String> {
        let result = unsafe {
            ShellExecuteW(null_mut(), wide("open").as_ptr(), wide(url).as_ptr(), null(), null(), SW_SHOWNORMAL)
        };
        if (result as isize) <= 32 {
            return Err("无法打开系统浏览器".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::download_url;

    #[test]
    fn supports_only_official_download_routes() {
        assert_eq!(download_url(7, false).unwrap(), "https://agentvn.space/download/start/7");
        assert_eq!(download_url(7, true).unwrap(), "https://agentvn.space/download/external/7");
        assert!(download_url(0, false).is_err());
        assert!(download_url(u32::MAX, true).is_err());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "performs a read-only call to the live AgentVN release feed"]
    fn reads_live_official_release_feed() {
        let body = super::windows::read_releases().unwrap();
        let feed: serde_json::Value = serde_json::from_str(&body).unwrap();
        let releases = feed["releases"].as_array().unwrap();
        let selected = releases.iter().find(|release| release["is_latest"] == true)
            .or_else(|| releases.first()).unwrap();
        println!("Official download page version: {}", selected["version"].as_str().unwrap());
        assert!(selected["assets"].is_array());
    }
}
