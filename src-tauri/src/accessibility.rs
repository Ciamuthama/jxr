use serde::Serialize;
use windows::{
    Win32::{
        Foundation::POINT,
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
            CoUninitialize,
        },
        UI::Accessibility::{
            CUIAutomation, IUIAutomation, IUIAutomationElement, UIA_ButtonControlTypeId,
            UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId,
            UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_MenuItemControlTypeId,
            UIA_PaneControlTypeId, UIA_RadioButtonControlTypeId, UIA_SplitButtonControlTypeId,
            UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_WindowControlTypeId,
        },
    },
    core::BSTR,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ControlInfo {
    pub(super) name: Option<String>,
    pub(super) control_type: Option<String>,
    pub(super) automation_id: Option<String>,
    pub(super) class_name: Option<String>,
    pub(super) framework_id: Option<String>,
    pub(super) ui_path: Vec<String>,
}

pub(super) struct MouseAutomation {
    automation: IUIAutomation,
    _apartment: ComApartment,
}

impl MouseAutomation {
    pub(super) fn new() -> Result<Self, String> {
        let apartment = ComApartment::initialize()?;
        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.map_err(
                |error| format!("Could not create the Windows UI Automation client: {error}"),
            )?;
        Ok(Self {
            automation,
            _apartment: apartment,
        })
    }

    pub(super) fn control_at_point(
        &self,
        process_id: u32,
        x: i32,
        y: i32,
    ) -> Result<Option<ControlInfo>, String> {
        let element = unsafe { self.automation.ElementFromPoint(POINT { x, y }) }
            .map_err(|error| format!("Could not inspect the accessible control: {error}"))?;
        let element_process_id = unsafe { element.CurrentProcessId() }
            .map_err(|error| format!("Could not identify the accessible control owner: {error}"))?;
        if element_process_id < 0 || element_process_id as u32 != process_id {
            return Ok(None);
        }

        let control_type_id = unsafe { element.CurrentControlType() }
            .map_err(|error| format!("Could not read the accessible control type: {error}"))?
            .0;
        let control_type = unsafe { element.CurrentLocalizedControlType() }
            .ok()
            .and_then(non_empty_bstr)
            .or_else(|| control_type_label(control_type_id).map(str::to_string));
        let name = accessible_name(&element, control_type_id);
        let mut ui_path = Vec::new();
        if let Some(segment) = control_segment(name.as_deref(), control_type.as_deref()) {
            ui_path.push(segment);
        }

        if let Ok(walker) = unsafe { self.automation.ControlViewWalker() } {
            let mut current = element.clone();
            for _ in 0..8 {
                let Ok(parent) = (unsafe { walker.GetParentElement(&current) }) else {
                    break;
                };
                let Ok(parent_process_id) = (unsafe { parent.CurrentProcessId() }) else {
                    break;
                };
                if parent_process_id < 0 || parent_process_id as u32 != process_id {
                    break;
                }
                let Ok(parent_type_id) = (unsafe { parent.CurrentControlType() }) else {
                    break;
                };
                let parent_type_id = parent_type_id.0;
                let parent_type = unsafe { parent.CurrentLocalizedControlType() }
                    .ok()
                    .and_then(non_empty_bstr)
                    .or_else(|| control_type_label(parent_type_id).map(str::to_string));
                let parent_name = accessible_name(&parent, parent_type_id);
                if let Some(segment) =
                    control_segment(parent_name.as_deref(), parent_type.as_deref())
                {
                    if ui_path.last() != Some(&segment) {
                        ui_path.push(segment);
                    }
                }
                current = parent;
            }
        }

        Ok(Some(ControlInfo {
            name,
            control_type,
            automation_id: unsafe { element.CurrentAutomationId() }
                .ok()
                .and_then(non_empty_bstr),
            class_name: unsafe { element.CurrentClassName() }
                .ok()
                .and_then(non_empty_bstr),
            framework_id: unsafe { element.CurrentFrameworkId() }
                .ok()
                .and_then(non_empty_bstr),
            ui_path,
        }))
    }
}

struct ComApartment;

impl ComApartment {
    fn initialize() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|error| format!("Could not initialize COM for UI Automation: {error}"))?;
        Ok(Self)
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn accessible_name(element: &IUIAutomationElement, control_type_id: i32) -> Option<String> {
    let name = if is_labelled_input(control_type_id) {
        unsafe { element.CurrentLabeledBy() }
            .ok()
            .and_then(|label| unsafe { label.CurrentName() }.ok())
    } else if control_type_allows_name(control_type_id) {
        unsafe { element.CurrentName() }.ok()
    } else {
        None
    };
    name.and_then(non_empty_bstr)
}

fn non_empty_bstr(value: BSTR) -> Option<String> {
    let value = value.to_string();
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    (!normalized.is_empty()).then_some(normalized)
}

fn control_segment(name: Option<&str>, control_type: Option<&str>) -> Option<String> {
    match (name, control_type) {
        (Some(name), Some(control_type)) => Some(format!("{name} ({control_type})")),
        (Some(name), None) => Some(name.to_string()),
        (None, Some(control_type)) => Some(control_type.to_string()),
        (None, None) => None,
    }
}

fn is_labelled_input(control_type_id: i32) -> bool {
    control_type_id == UIA_EditControlTypeId.0
        || control_type_id == UIA_DocumentControlTypeId.0
        || control_type_id == UIA_ComboBoxControlTypeId.0
}

fn control_type_allows_name(control_type_id: i32) -> bool {
    control_type_id == UIA_ButtonControlTypeId.0
        || control_type_id == UIA_CheckBoxControlTypeId.0
        || control_type_id == UIA_HyperlinkControlTypeId.0
        || control_type_id == UIA_MenuItemControlTypeId.0
        || control_type_id == UIA_RadioButtonControlTypeId.0
        || control_type_id == UIA_SplitButtonControlTypeId.0
        || control_type_id == UIA_TabItemControlTypeId.0
}

fn control_type_label(control_type_id: i32) -> Option<&'static str> {
    match control_type_id {
        id if id == UIA_ButtonControlTypeId.0 => Some("button"),
        id if id == UIA_CheckBoxControlTypeId.0 => Some("check box"),
        id if id == UIA_ComboBoxControlTypeId.0 => Some("combo box"),
        id if id == UIA_EditControlTypeId.0 => Some("edit"),
        id if id == UIA_HyperlinkControlTypeId.0 => Some("hyperlink"),
        id if id == UIA_MenuItemControlTypeId.0 => Some("menu item"),
        id if id == UIA_RadioButtonControlTypeId.0 => Some("radio button"),
        id if id == UIA_SplitButtonControlTypeId.0 => Some("split button"),
        id if id == UIA_TabItemControlTypeId.0 => Some("tab item"),
        id if id == UIA_TextControlTypeId.0 => Some("text"),
        id if id == UIA_DocumentControlTypeId.0 => Some("document"),
        id if id == UIA_WindowControlTypeId.0 => Some("window"),
        id if id == UIA_PaneControlTypeId.0 => Some("pane"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        UIA_ButtonControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId, control_segment,
        control_type_allows_name, is_labelled_input,
    };

    #[test]
    fn editable_controls_use_associated_labels_instead_of_their_contents() {
        assert!(is_labelled_input(UIA_EditControlTypeId.0));
        assert!(is_labelled_input(UIA_DocumentControlTypeId.0));
        assert!(!control_type_allows_name(UIA_EditControlTypeId.0));
        assert!(!control_type_allows_name(UIA_DocumentControlTypeId.0));
        assert!(control_type_allows_name(UIA_ButtonControlTypeId.0));
    }

    #[test]
    fn control_path_segments_include_accessible_names_and_types() {
        assert_eq!(
            control_segment(Some("Save"), Some("button")),
            Some("Save (button)".to_string())
        );
        assert_eq!(
            control_segment(None, Some("edit")),
            Some("edit".to_string())
        );
    }
}
