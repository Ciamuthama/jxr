use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, RgbaImage, codecs::jpeg::JpegEncoder};
use rdev::{Button, Event, EventType};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    io::Cursor,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, State};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
mod accessibility;
use accessibility::{ControlInfo, MouseAutomation};
use xcap::{Monitor, Window};

const SCREENSHOT_JPEG_QUALITY: u8 = 70;
const CAPTURE_SETTLE_DELAY: Duration = Duration::from_millis(1);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowInfo {
    id: u32,
    process_id: u32,
    title: String,
    app_name: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TargetAction {
    window_id: u32,
    window_title: String,
    x: i32,
    y: i32,
    action: String,
    highlight_click: bool,
    control: Option<ControlInfo>,
    control_lookup_warning: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CapturedAction {
    sequence: u64,
    action: TargetAction,
    screenshot: Option<String>,
    error: Option<String>,
}

struct CaptureSequencer {
    next_sequence: u64,
    pending: BTreeMap<u64, CapturedAction>,
}

impl CaptureSequencer {
    fn new() -> Self {
        Self {
            next_sequence: 1,
            pending: BTreeMap::new(),
        }
    }

    fn complete(&mut self, capture: CapturedAction) -> Vec<CapturedAction> {
        if capture.sequence < self.next_sequence {
            return Vec::new();
        }

        self.pending.insert(capture.sequence, capture);
        let mut ready = Vec::new();
        while let Some(capture) = self.pending.remove(&self.next_sequence) {
            ready.push(capture);
            self.next_sequence += 1;
        }
        ready
    }
}

#[derive(Clone)]
struct RecordingTarget {
    window_id: u32,
    process_id: u32,
    window_title: String,
    active: bool,
}

struct AppState {
    target: Arc<Mutex<Option<RecordingTarget>>>,
    listener_started: Arc<AtomicBool>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            target: Arc::new(Mutex::new(None)),
            listener_started: Arc::new(AtomicBool::new(false)),
        }
    }
}

fn window_info(window: &Window) -> Result<WindowInfo, String> {
    Ok(WindowInfo {
        id: window.id().map_err(|error| error.to_string())?,
        process_id: window.pid().map_err(|error| error.to_string())?,
        title: window.title().map_err(|error| error.to_string())?,
        app_name: window.app_name().map_err(|error| error.to_string())?,
        x: window.x().map_err(|error| error.to_string())?,
        y: window.y().map_err(|error| error.to_string())?,
        width: window.width().map_err(|error| error.to_string())?,
        height: window.height().map_err(|error| error.to_string())?,
    })
}

#[tauri::command]
fn list_windows() -> Result<Vec<WindowInfo>, String> {
    let current_process = std::process::id();
    Window::all()
        .map_err(|error| format!("Could not list windows: {error}"))?
        .iter()
        .filter_map(|window| match window_info(window) {
            Ok(info)
                if info.process_id != current_process
                    && !info.title.trim().is_empty()
                    && info.width > 0
                    && info.height > 0 =>
            {
                Some(Ok(info))
            }
            Ok(_) => None,
            Err(error) => Some(Err(error)),
        })
        .collect()
}

fn find_window(window_id: u32) -> Result<Window, String> {
    Window::all()
        .map_err(|error| format!("Could not inspect windows: {error}"))?
        .into_iter()
        .find(|window| window.id().ok() == Some(window_id))
        .ok_or_else(|| "The selected window is no longer available.".to_string())
}

fn spawn_capture_task(task: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
    thread::Builder::new()
        .name("jxr-screenshot-capture".to_string())
        .spawn(move || {
            thread::sleep(CAPTURE_SETTLE_DELAY);
            task();
        })
        .map(|_| ())
}

fn publish_capture_result(
    app: &AppHandle,
    sequencer: &Mutex<CaptureSequencer>,
    capture: CapturedAction,
) {
    let ready = match sequencer.lock() {
        Ok(mut sequencer) => sequencer.complete(capture),
        Err(_) => {
            let _ = app.emit(
                "capture-error",
                "Screenshot ordering state is unavailable; some actions may not appear.",
            );
            return;
        }
    };

    for capture in ready {
        if let Err(error) = app.emit("captured-action", capture) {
            let _ = app.emit(
                "capture-error",
                format!("Could not deliver a captured action: {error}"),
            );
            break;
        }
    }
}

fn start_mouse_listener(app: AppHandle, state: &AppState) {
    if state
        .listener_started
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let target = Arc::clone(&state.target);
    let listener_started = Arc::clone(&state.listener_started);
    let listener_app = app.clone();
    thread::spawn(move || {
        let (automation, automation_error) = match MouseAutomation::new() {
            Ok(automation) => (Some(automation), None),
            Err(error) => (None, Some(error)),
        };
        let mut pointer_position = None;
        let mut last_scroll_capture: Option<(Instant, &'static str)> = None;
        //let mut return_key_down = false;
        let mut action_sequence = 0_u64;
        let capture_sequencer = Arc::new(Mutex::new(CaptureSequencer::new()));
        let mut accessibility_warning_reported = false;
        let listener_result = rdev::listen(move |event: Event| {
            if let EventType::MouseMove { x, y } = event.event_type {
                pointer_position = Some((x.round() as i32, y.round() as i32));
                return;
            }

            let (action, is_wheel, highlight_click) = match event.event_type {
                EventType::ButtonPress(button) => {
                    let Some(action) = mouse_button_action(button) else {
                        return;
                    };
                    (action, false, true)
                }
                EventType::Wheel { delta_x, delta_y } => {
                    let Some(action) = wheel_action(delta_x, delta_y) else {
                        return;
                    };
                    (action, true, true)
                }
               
                _ => return,
            };
            let Some((x, y)) = pointer_position else {
                return;
            };

            let now = Instant::now();
            if is_wheel
                && last_scroll_capture.is_some_and(|(last, previous_action)| {
                    previous_action == action
                        && now.duration_since(last) < Duration::from_millis(400)
                })
            {
                return;
            }

            let target = match target.lock() {
                Ok(target) => target.clone(),
                Err(_) => {
                    let _ = listener_app.emit(
                        "capture-error",
                        "The recorder could not read its target window state.",
                    );
                    return;
                }
            };
            let Some(target) = target.filter(|target| target.active) else {
                return;
            };
            if !highlight_click && foreground_process_id() != Some(target.process_id) {
                return;
            }
            match capture_target_action(&target, x, y, action, highlight_click, automation.as_ref())
            {
                Ok(Some(mut recorded_action)) => {
                    action_sequence = action_sequence.saturating_add(1);
                    if is_wheel {
                        last_scroll_capture = Some((now, action));
                    }
                    if !accessibility_warning_reported {
                        recorded_action.control_lookup_warning = automation_error
                            .as_ref()
                            .map(|error| {
                                format!(
                                    "Windows UI Automation is unavailable ({error}). The step was saved with coordinates."
                                )
                            })
                            .or_else(|| recorded_action.control_lookup_warning.take());
                        accessibility_warning_reported =
                            recorded_action.control_lookup_warning.is_some();
                    } else {
                        recorded_action.control_lookup_warning = None;
                    }

                    let sequence = action_sequence;
                    let window_id = recorded_action.window_id;
                    let action_x = recorded_action.x;
                    let action_y = recorded_action.y;
                    let highlight_click = recorded_action.highlight_click;
                    let thread_action = recorded_action.clone();
                    let thread_app = listener_app.clone();
                    let thread_sequencer = Arc::clone(&capture_sequencer);
                    if let Err(error) = spawn_capture_task(move || {
                        let (screenshot, capture_error) = match capture_target_region(
                            window_id,
                            action_x,
                            action_y,
                            highlight_click,
                        ) {
                            Ok(screenshot) => (Some(screenshot), None),
                            Err(error) => (None, Some(error)),
                        };
                        publish_capture_result(
                            &thread_app,
                            &thread_sequencer,
                            CapturedAction {
                                sequence,
                                action: thread_action,
                                screenshot,
                                error: capture_error,
                            },
                        );
                    }) {
                        publish_capture_result(
                            &listener_app,
                            &capture_sequencer,
                            CapturedAction {
                                sequence,
                                action: recorded_action,
                                screenshot: None,
                                error: Some(format!("Could not start screenshot capture: {error}")),
                            },
                        );
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = listener_app.emit("capture-error", error);
                }
            }
        });
        if let Err(error) = listener_result {
            listener_started.store(false, Ordering::SeqCst);
            let _ = app.emit(
                "capture-error",
                format!("Windows could not start mouse monitoring: {error:?}"),
            );
        }
    });
}

fn capture_target_action(
    target: &RecordingTarget,
    x: i32,
    y: i32,
    action: &str,
    highlight_click: bool,
    automation: Option<&MouseAutomation>,
) -> Result<Option<TargetAction>, String> {
    let windows = Window::all()
        .map_err(|error| format!("Could not inspect windows after mouse action: {error}"))?;

    // The topmost window wins; otherwise JXR over the target is misattributed.
    for window in windows {
        let window_x = window.x().map_err(|error| error.to_string())?;
        let window_y = window.y().map_err(|error| error.to_string())?;
        let width = window.width().map_err(|error| error.to_string())?;
        let height = window.height().map_err(|error| error.to_string())?;
        if point_in_bounds(window_x, window_y, width, height, x, y) {
            let owner = window.pid().map_err(|error| error.to_string())?;
            if owner != target.process_id {
                return Ok(None);
            }
            let (control, control_lookup_warning) = match automation {
                Some(automation) => match automation.control_at_point(target.process_id, x, y) {
                    Ok(control) => (control, None),
                    Err(error) => (None, Some(error)),
                },
                None => (None, None),
            };
            return Ok(Some(TargetAction {
                window_id: target.window_id,
                window_title: target.window_title.clone(),
                x,
                y,
                action: action.to_string(),
                highlight_click,
                control,
                control_lookup_warning,
            }));
        }
    }
    Ok(None)
}

fn foreground_process_id() -> Option<u32> {
    let window = unsafe { GetForegroundWindow() };
    if window.0.is_null() {
        return None;
    }

    let mut process_id = 0;
    unsafe {
        GetWindowThreadProcessId(window, Some(&mut process_id));
    }
    (process_id != 0).then_some(process_id)
}

// fn keyboard_action(key: Key) -> Option<&'static str> {
//     match key {
//         Key::Return => Some("Keyboard action (key not recorded)"),
//         _ => None,
//     }
// }

fn mouse_button_action(button: Button) -> Option<&'static str> {
    match button {
        Button::Left => Some("Click"),
        Button::Right => Some("Click"),
        Button::Middle => Some("Click"),
        Button::Unknown(_) => Some("Click"),
    }
}

fn wheel_action(delta_x: i64, delta_y: i64) -> Option<&'static str> {
    if delta_y > 0 {
        Some("Mouse wheel up")
    } else if delta_y < 0 {
        Some("Mouse wheel down")
    } else if delta_x > 0 {
        Some("Mouse wheel right")
    } else if delta_x < 0 {
        Some("Mouse wheel left")
    } else {
        None
    }
}

fn point_in_bounds(left: i32, top: i32, width: u32, height: u32, x: i32, y: i32) -> bool {
    x >= left
        && y >= top
        && x < left.saturating_add(width as i32)
        && y < top.saturating_add(height as i32)
}

#[tauri::command]
fn start_recording(
    window_id: u32,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WindowInfo, String> {
    let window = find_window(window_id)?;
    let info = window_info(&window)?;
    if info.process_id == std::process::id() {
        return Err("The recorder window cannot be recorded.".to_string());
    }

    {
        let mut target = state
            .target
            .lock()
            .map_err(|_| "The recorder target state is unavailable.".to_string())?;
        *target = Some(RecordingTarget {
            window_id: info.id,
            process_id: info.process_id,
            window_title: info.title.clone(),
            active: true,
        });
    }
    start_mouse_listener(app, &state);
    Ok(info)
}

#[tauri::command]
fn set_recording(active: bool, state: State<'_, AppState>) -> Result<(), String> {
    let mut target = state
        .target
        .lock()
        .map_err(|_| "The recorder target state is unavailable.".to_string())?;
    let target = target
        .as_mut()
        .ok_or_else(|| "Choose a window before recording.".to_string())?;
    target.active = active;
    Ok(())
}

#[tauri::command]
fn stop_recording(state: State<'_, AppState>) -> Result<(), String> {
    let mut target = state
        .target
        .lock()
        .map_err(|_| "The recorder target state is unavailable.".to_string())?;
    *target = None;
    Ok(())
}

fn capture_target_region(
    window_id: u32,
    x: i32,
    y: i32,
    highlight_click: bool,
) -> Result<String, String> {
    let target_window = find_window(window_id)?;
    let process_id = target_window
        .pid()
        .map_err(|error| format!("Could not identify the selected application: {error}"))?;
    let monitor = Monitor::from_point(x, y).map_err(|error| {
        format!("Could not locate the display for the captured action: {error}")
    })?;
    let monitor_bounds = ScreenRect::from_monitor(&monitor)?;
    let mut capture_bounds: Option<ScreenRect> = None;

    for window in
        Window::all().map_err(|error| format!("Could not inspect application pop-ups: {error}"))?
    {
        if window
            .pid()
            .map_err(|error| format!("Could not identify an application pop-up: {error}"))?
            != process_id
        {
            continue;
        }

        if let Some(window_bounds) = ScreenRect::from_window(&window)?.intersection(monitor_bounds)
        {
            capture_bounds = Some(match capture_bounds {
                Some(bounds) => bounds.union(window_bounds),
                None => window_bounds,
            });
        }
    }

    let capture_bounds = capture_bounds.ok_or_else(|| {
        "No visible application window or pop-up was found on the action display.".to_string()
    })?;
    let mut image = monitor
        .capture_region(
            (capture_bounds.left - monitor_bounds.left) as u32,
            (capture_bounds.top - monitor_bounds.top) as u32,
            capture_bounds.width() as u32,
            capture_bounds.height() as u32,
        )
        .map_err(|error| format!("Could not capture the application display region: {error}"))?;
    if highlight_click {
        draw_click_marker(
            &mut image,
            x.saturating_sub(capture_bounds.left),
            y.saturating_sub(capture_bounds.top),
        );
    }
    Ok(STANDARD.encode(encode_screenshot(image)?))
}

fn encode_screenshot(image: RgbaImage) -> Result<Vec<u8>, String> {
    let mut jpeg = Cursor::new(Vec::new());
    JpegEncoder::new_with_quality(&mut jpeg, SCREENSHOT_JPEG_QUALITY)
        .encode_image(&DynamicImage::ImageRgba8(image))
        .map_err(|error| format!("Could not encode the screenshot: {error}"))?;
    Ok(jpeg.into_inner())
}

fn draw_click_marker(image: &mut RgbaImage, center_x: i32, center_y: i32) {
    if center_x < 0
        || center_y < 0
        || center_x >= image.width() as i32
        || center_y >= image.height() as i32
    {
        return;
    }

    for offset_y in -19_i32..=19 {
        for offset_x in -19_i32..=19 {
            let distance_squared = offset_x * offset_x + offset_y * offset_y;
            let color: [u8; 4] = if (14 * 14..=17 * 17).contains(&distance_squared) {
                [47, 255, 91, 225]
            } else if (17 * 17..=19 * 19).contains(&distance_squared) {
                [16, 40, 22, 210]
            } else if distance_squared <= 2 * 2 {
                [255, 255, 255, 240]
            } else {
                continue;
            };

            let x = (center_x + offset_x) as u32;
            let y = (center_y + offset_y) as u32;
            if x >= image.width() || y >= image.height() {
                continue;
            }

            let pixel = image.get_pixel_mut(x, y);
            let alpha = u16::from(color[3]);
            let inverse_alpha = 255 - alpha;
            for (channel, overlay) in pixel.0[..3].iter_mut().zip(color[..3].iter()) {
                *channel = ((u16::from(*overlay) * alpha + u16::from(*channel) * inverse_alpha)
                    / 255) as u8;
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl ScreenRect {
    fn from_monitor(monitor: &Monitor) -> Result<Self, String> {
        let left = monitor.x().map_err(|error| error.to_string())?;
        let top = monitor.y().map_err(|error| error.to_string())?;
        let width = i32::try_from(monitor.width().map_err(|error| error.to_string())?)
            .map_err(|_| "The display width is out of range.".to_string())?;
        let height = i32::try_from(monitor.height().map_err(|error| error.to_string())?)
            .map_err(|_| "The display height is out of range.".to_string())?;
        Ok(Self {
            left,
            top,
            right: left.saturating_add(width),
            bottom: top.saturating_add(height),
        })
    }

    fn from_window(window: &Window) -> Result<Self, String> {
        let left = window.x().map_err(|error| error.to_string())?;
        let top = window.y().map_err(|error| error.to_string())?;
        let width = i32::try_from(window.width().map_err(|error| error.to_string())?)
            .map_err(|_| "The application window width is out of range.".to_string())?;
        let height = i32::try_from(window.height().map_err(|error| error.to_string())?)
            .map_err(|_| "The application window height is out of range.".to_string())?;
        Ok(Self {
            left,
            top,
            right: left.saturating_add(width),
            bottom: top.saturating_add(height),
        })
    }

    fn intersection(self, other: Self) -> Option<Self> {
        let rect = Self {
            left: self.left.max(other.left),
            top: self.top.max(other.top),
            right: self.right.min(other.right),
            bottom: self.bottom.min(other.bottom),
        };
        (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
    }

    fn union(self, other: Self) -> Self {
        Self {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }

    fn width(self) -> i32 {
        self.right - self.left
    }

    fn height(self) -> i32 {
        self.bottom - self.top
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            list_windows,
            start_recording,
            set_recording,
            stop_recording,
        ])
        .run(tauri::generate_context!())
        .expect("error while running JXR");
}

#[cfg(test)]
mod tests {
    use super::{
        CaptureSequencer, CapturedAction, ScreenRect, TargetAction, WindowInfo, draw_click_marker,
        encode_screenshot, mouse_button_action, point_in_bounds,
        spawn_capture_task, wheel_action,
    };
    use image::{Rgba, RgbaImage};
    use rdev::{Button, Key};
    use std::{
        sync::{Arc, Barrier, mpsc},
        time::Duration,
    };

    fn window() -> WindowInfo {
        WindowInfo {
            id: 1,
            process_id: 2,
            title: "Test window".to_string(),
            app_name: "Test app".to_string(),
            x: 100,
            y: 200,
            width: 300,
            height: 150,
        }
    }

    fn captured_action(sequence: u64, error: Option<&str>) -> CapturedAction {
        CapturedAction {
            sequence,
            action: TargetAction {
                window_id: 1,
                window_title: "Test window".to_string(),
                x: 10,
                y: 20,
                action: "Left click".to_string(),
                highlight_click: true,
                control: None,
                control_lookup_warning: None,
            },
            screenshot: error.is_none().then(|| "jpeg".to_string()),
            error: error.map(str::to_string),
        }
    }

    #[test]
    fn concurrent_capture_results_are_released_in_original_action_order() {
        let mut sequencer = CaptureSequencer::new();

        assert!(sequencer.complete(captured_action(2, None)).is_empty());
        let ready = sequencer.complete(captured_action(1, None));

        assert_eq!(
            ready
                .iter()
                .map(|capture| capture.sequence)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
    }

    #[test]
    fn failed_capture_advances_sequence_without_blocking_later_actions() {
        let mut sequencer = CaptureSequencer::new();

        let failed = sequencer.complete(captured_action(1, Some("capture failed")));
        let next = sequencer.complete(captured_action(2, None));

        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].error.as_deref(), Some("capture failed"));
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].sequence, 2);
    }

    #[test]
    fn capture_tasks_can_wait_and_finish_concurrently() {
        let barrier = Arc::new(Barrier::new(2));
        let (sender, receiver) = mpsc::channel();

        for _ in 0..2 {
            let barrier = Arc::clone(&barrier);
            let sender = sender.clone();
            spawn_capture_task(move || {
                barrier.wait();
                sender.send(()).expect("receiver should remain open");
            })
            .expect("capture worker should start");
        }
        drop(sender);

        for _ in 0..2 {
            receiver
                .recv_timeout(Duration::from_secs(2))
                .expect("both capture workers should complete");
        }
    }

    #[test]
    fn point_inside_window_bounds_is_matched() {
        let window = window();
        assert!(point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            100,
            200
        ));
        assert!(point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            399,
            349
        ));
    }

    #[test]
    fn point_outside_or_on_exclusive_edge_is_not_matched() {
        let window = window();
        assert!(!point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            99,
            200
        ));
        assert!(!point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            100,
            199
        ));
        assert!(!point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            400,
            250
        ));
        assert!(!point_in_bounds(
            window.x,
            window.y,
            window.width,
            window.height,
            200,
            350
        ));
    }

    #[test]
    fn mouse_actions_include_common_buttons_and_wheel_directions() {
        assert_eq!(mouse_button_action(Button::Left), Some("Left click"));
        assert_eq!(mouse_button_action(Button::Right), Some("Right click"));
        assert_eq!(mouse_button_action(Button::Middle), Some("Middle click"));
        assert_eq!(wheel_action(0, 120), Some("Mouse wheel up"));
        assert_eq!(wheel_action(0, -120), Some("Mouse wheel down"));
        assert_eq!(wheel_action(120, 0), Some("Mouse wheel right"));
        assert_eq!(wheel_action(-120, 0), Some("Mouse wheel left"));
        assert_eq!(wheel_action(0, 0), None);
    }

    #[test]
    fn click_marker_highlights_the_click_location_without_covering_the_screen() {
        let mut image = RgbaImage::from_pixel(41, 41, Rgba([100, 100, 100, 255]));

        draw_click_marker(&mut image, 20, 20);

        assert_ne!(image.get_pixel(20, 3), &Rgba([100, 100, 100, 255]));
        assert_ne!(image.get_pixel(20, 20), &Rgba([100, 100, 100, 255]));
        assert_eq!(image.get_pixel(0, 0), &Rgba([100, 100, 100, 255]));
    }

    #[test]
    fn click_marker_is_skipped_when_the_click_is_outside_the_screenshot() {
        let mut image = RgbaImage::from_pixel(20, 20, Rgba([100, 100, 100, 255]));
        let original = image.clone();

        draw_click_marker(&mut image, 30, 30);

        assert_eq!(image, original);
    }

    #[test]
    fn screenshots_are_encoded_as_jpeg() {
        let image = RgbaImage::from_pixel(8, 8, Rgba([100, 100, 100, 255]));
        let jpeg = encode_screenshot(image).expect("screenshot should encode");

        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
        assert!(jpeg.ends_with(&[0xFF, 0xD9]));
    }

    #[test]
    fn screenshot_bounds_union_popups_and_clip_to_the_action_display() {
        let application = ScreenRect {
            left: 100,
            top: 100,
            right: 800,
            bottom: 600,
        };
        let dropdown = ScreenRect {
            left: 120,
            top: 120,
            right: 360,
            bottom: 820,
        };
        let monitor = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };

        assert_eq!(
            application.union(dropdown).intersection(monitor),
            Some(ScreenRect {
                left: 100,
                top: 100,
                right: 800,
                bottom: 820,
            })
        );
    }

    #[test]
    fn screenshot_bounds_exclude_windows_on_other_displays() {
        let other_display = ScreenRect {
            left: 2000,
            top: 100,
            right: 2400,
            bottom: 500,
        };
        let action_display = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };

        assert_eq!(other_display.intersection(action_display), None);
    }
}
