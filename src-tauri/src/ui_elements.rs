//! 屏幕指引：用 UI Automation 列出窗口中可以操作的界面元素（按钮、菜单项、输入框、标签页……）
//! 与它们在屏幕上的位置（物理像素）。前端把这些元素编号画在截图上，让模型按编号选出要操作的元素，
//! 箭头与高亮框就能准确地标在元素上——比让模型从截图估计坐标准确得多。
//!
//! 拿不到元素时（自绘界面、游戏，或者目标程序以管理员身份运行）返回空列表，前端改为让模型直接在截图上给出位置。

use std::{sync::mpsc, thread, time::Duration};

use serde::Serialize;

/// 一个界面元素，位置为屏幕上的物理像素
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiElement {
  pub name: String,
  /// 控件类型，如「按钮」「菜单项」
  pub kind: &'static str,
  pub x: i32,
  pub y: i32,
  pub width: i32,
  pub height: i32,
  pub enabled: bool,
}

/// UI Automation 读到的原始元素
#[derive(Clone, Debug)]
pub struct RawElement {
  pub name: String,
  pub control_type: i32,
  /// 左、上、右、下
  pub rect: (i32, i32, i32, i32),
  pub enabled: bool,
}

/// 最多返回多少个元素（都会编号画在截图上，太多看不清）
const MAX_ELEMENTS: usize = 120;
/// 元素的宽、高至少这么大才列出（太小的看不清，也很难点中）
const MIN_SIZE: i32 = 6;
/// 名称最长保留的字数
const MAX_NAME_CHARS: usize = 60;
/// 列出元素最多等多久：复杂的界面（如网页）可能有上千个元素，超时就不用了
const TIMEOUT: Duration = Duration::from_secs(5);

/// 可以操作的控件类型（UI Automation 的控件类型 id → 名称）
const CONTROL_TYPES: &[(i32, &str)] = &[
  (50000, "按钮"),
  (50002, "复选框"),
  (50003, "下拉框"),
  (50004, "输入框"),
  (50005, "链接"),
  (50007, "列表项"),
  (50011, "菜单项"),
  (50013, "单选按钮"),
  (50015, "滑块"),
  (50016, "数值框"),
  (50019, "标签页"),
  (50024, "树节点"),
  (50029, "数据项"),
  (50031, "按钮"),
  (50035, "表头"),
];

fn kind_of(control_type: i32) -> Option<&'static str> {
  CONTROL_TYPES.iter().find(|(id, _)| *id == control_type).map(|(_, name)| *name)
}

fn clean_name(name: &str) -> String {
  let collapsed = name.split_whitespace().collect::<Vec<_>>().join(" ");
  if collapsed.chars().count() > MAX_NAME_CHARS {
    format!("{}…", collapsed.chars().take(MAX_NAME_CHARS).collect::<String>())
  }
  else {
    collapsed
  }
}

/// 筛选元素：只要可以操作的控件；裁剪到窗口范围内，太小的、铺满整个窗口的（容器）不要；
/// 位置相同的只保留一个（优先有名称的）；有名称的排在前面，最多 MAX_ELEMENTS 个，按从上到下、从左到右排列
pub fn select_elements(raw: Vec<RawElement>, window: (i32, i32, i32, i32)) -> Vec<UiElement> {
  let (wl, wt, wr, wb) = window;
  let window_area = i64::from((wr - wl).max(1)) * i64::from((wb - wt).max(1));
  let mut kept: Vec<UiElement> = Vec::new();
  for element in raw {
    let Some(kind) = kind_of(element.control_type) else { continue };
    let (l, t, r, b) = element.rect;
    let (l, t, r, b) = (l.max(wl), t.max(wt), r.min(wr), b.min(wb));
    let (width, height) = (r - l, b - t);
    if width < MIN_SIZE || height < MIN_SIZE {
      continue;
    }
    if i64::from(width) * i64::from(height) > window_area * 9 / 10 {
      continue;
    }
    let name = clean_name(&element.name);
    if let Some(existing) = kept.iter_mut().find(|item| (item.x, item.y, item.width, item.height) == (l, t, width, height)) {
      if existing.name.is_empty() && !name.is_empty() {
        existing.name = name;
        existing.kind = kind;
      }
      continue;
    }
    kept.push(UiElement { name, kind, x: l, y: t, width, height, enabled: element.enabled });
  }
  // 有名称的优先；数量够了以后，再按位置排列
  kept.sort_by_key(|item| item.name.is_empty());
  kept.truncate(MAX_ELEMENTS);
  kept.sort_by_key(|item| (item.y, item.x));
  kept
}

/// 列出窗口（xcap 的窗口 id，即 HWND）中可以操作的界面元素；拿不到、或者超时时返回空列表。会阻塞，在后台线程中调用
pub fn list_elements(id: u32) -> Vec<UiElement> {
  // UI Automation 遇到复杂的界面可能很慢，又不能中途取消：放在单独的线程中，超时就不再等它
  let (sender, receiver) = mpsc::channel();
  thread::spawn(move || {
    let _ = sender.send(imp::list(id));
  });
  match receiver.recv_timeout(TIMEOUT) {
    Ok(Ok(elements)) => elements,
    Ok(Err(error)) => {
      eprintln!("[ui-elements] 读取界面元素失败：{error}");
      Vec::new()
    }
    Err(_) => Vec::new(),
  }
}

#[cfg(windows)]
mod imp {
  use windows::Win32::{
    Foundation::HWND,
    System::{
      Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
      Variant::{VARIANT, VT_BOOL, VT_I4},
    },
    UI::Accessibility::*,
  };
  use windows::Win32::Foundation::VARIANT_FALSE;

  use super::{select_elements, RawElement, UiElement, CONTROL_TYPES};

  /// 检查的元素数量上限（复杂的网页可能有上千个）
  const MAX_SCAN: i32 = 3000;

  fn variant_i32(value: i32) -> VARIANT {
    let mut variant = VARIANT::default();
    unsafe {
      (*variant.Anonymous.Anonymous).vt = VT_I4;
      (*variant.Anonymous.Anonymous).Anonymous.lVal = value;
    }
    variant
  }

  fn variant_false() -> VARIANT {
    let mut variant = VARIANT::default();
    unsafe {
      (*variant.Anonymous.Anonymous).vt = VT_BOOL;
      (*variant.Anonymous.Anonymous).Anonymous.boolVal = VARIANT_FALSE;
    }
    variant
  }

  /// 窗口在屏幕上的位置（与截图的范围一致：去掉了 Windows 10 起不可见的边框）
  fn window_rect(id: u32) -> Result<(i32, i32, i32, i32), String> {
    let window = xcap::Window::all()
      .map_err(|e| format!("无法获取窗口列表：{e}"))?
      .into_iter()
      .find(|w| w.id().ok() == Some(id))
      .ok_or("窗口已经关闭了")?;
    let (x, y) = (window.x().unwrap_or(0), window.y().unwrap_or(0));
    let (width, height) = (window.width().unwrap_or(0) as i32, window.height().unwrap_or(0) as i32);
    Ok((x, y, x + width, y + height))
  }

  pub fn list(id: u32) -> Result<Vec<UiElement>, String> {
    let window = window_rect(id)?;
    unsafe {
      let initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
      let result = read_elements(id);
      if initialized {
        CoUninitialize();
      }
      // 读取失败（如目标程序以管理员身份运行）时当作没有元素
      Ok(select_elements(result.unwrap_or_default(), window))
    }
  }

  fn read_elements(id: u32) -> windows::core::Result<Vec<RawElement>> {
    // UI Automation 是 COM 接口，调用都是 unsafe 的
    unsafe {
      let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
      let root = automation.ElementFromHandle(HWND(id as usize as *mut _))?;

      // 一次取回需要的属性，避免逐个元素跨进程查询
      let cache = automation.CreateCacheRequest()?;
      for property in [UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsEnabledPropertyId] {
        cache.AddProperty(property)?;
      }

      // 只要屏幕上可见的、可以操作的控件
      let mut types: Option<IUIAutomationCondition> = None;
      for (control_type, _) in CONTROL_TYPES {
        let condition = automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &variant_i32(*control_type))?;
        types = Some(match types {
          Some(previous) => automation.CreateOrCondition(&previous, &condition)?,
          None => condition,
        });
      }
      let visible = automation.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &variant_false())?;
      let condition = automation.CreateAndCondition(&types.expect("至少有一种控件类型"), &visible)?;

      let found = root.FindAllBuildCache(TreeScope_Descendants, &condition, &cache)?;
      let count = found.Length()?.min(MAX_SCAN);
      let mut elements = Vec::with_capacity(count as usize);
      for index in 0..count {
        let Ok(element) = found.GetElement(index) else { continue };
        let Ok(rect) = element.CachedBoundingRectangle() else { continue };
        elements.push(RawElement {
          name: element.CachedName().map(|name| name.to_string()).unwrap_or_default(),
          control_type: element.CachedControlType().map(|kind| kind.0).unwrap_or_default(),
          rect: (rect.left, rect.top, rect.right, rect.bottom),
          enabled: element.CachedIsEnabled().map(|enabled| enabled.as_bool()).unwrap_or(true),
        });
      }
      Ok(elements)
    }
  }
}

#[cfg(not(windows))]
mod imp {
  use super::UiElement;

  /// 其他系统暂不支持：前端改为让模型直接在截图上给出位置
  pub fn list(_id: u32) -> Result<Vec<UiElement>, String> {
    Ok(Vec::new())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn raw(name: &str, control_type: i32, rect: (i32, i32, i32, i32)) -> RawElement {
    RawElement { name: name.into(), control_type, rect, enabled: true }
  }

  const WINDOW: (i32, i32, i32, i32) = (100, 100, 1100, 900);

  #[test]
  fn keeps_visible_controls_clipped_to_the_window() {
    let elements = select_elements(
      vec![
        raw("设置", 50000, (900, 110, 980, 140)),
        raw("正文", 50020, (120, 200, 800, 600)),
        raw("容器", 50000, (100, 100, 1100, 900)),
        raw("太小", 50000, (300, 300, 303, 330)),
        raw("窗口外", 50000, (1200, 100, 1300, 140)),
        raw("  文件\n  菜单 ", 50011, (90, 104, 160, 130)),
      ],
      WINDOW,
    );
    assert_eq!(
      elements,
      vec![
        UiElement { name: "文件 菜单".into(), kind: "菜单项", x: 100, y: 104, width: 60, height: 26, enabled: true },
        UiElement { name: "设置".into(), kind: "按钮", x: 900, y: 110, width: 80, height: 30, enabled: true },
      ]
    );
  }

  #[test]
  fn merges_elements_at_the_same_place_and_prefers_named_ones() {
    let elements = select_elements(
      vec![raw("", 50000, (200, 200, 260, 230)), raw("确定", 50000, (200, 200, 260, 230)), raw("", 50004, (300, 300, 500, 330))],
      WINDOW,
    );
    assert_eq!(elements.iter().map(|item| item.name.as_str()).collect::<Vec<_>>(), vec!["确定", ""]);
  }

  #[test]
  fn keeps_named_elements_first_when_there_are_too_many() {
    let mut raw_elements: Vec<RawElement> = (0..150).map(|i| raw("", 50000, (110 + i, 110 + i * 5, 140 + i, 130 + i * 5))).collect();
    raw_elements.push(raw("保存", 50000, (1000, 850, 1060, 880)));
    let elements = select_elements(raw_elements, WINDOW);
    assert_eq!(elements.len(), MAX_ELEMENTS);
    assert!(elements.iter().any(|item| item.name == "保存"));
    // 按从上到下排列
    assert!(elements.windows(2).all(|pair| (pair[0].y, pair[0].x) <= (pair[1].y, pair[1].x)));
  }

  /// 需要桌面环境：依次列出打开着的窗口中的元素，至少有一个窗口能列出元素（检查 UI Automation 能用）
  #[cfg(windows)]
  #[test]
  #[ignore = "需要桌面环境与打开着的窗口"]
  fn lists_elements_of_open_windows() {
    unsafe {
      windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let windows: Vec<_> = xcap::Window::all()
      .unwrap()
      .into_iter()
      .filter(|w| !w.is_minimized().unwrap_or(true) && !w.title().unwrap_or_default().is_empty())
      .collect();
    let mut found = false;
    for window in windows.iter().take(8) {
      let elements = imp::list(window.id().unwrap()).unwrap();
      eprintln!("「{}」：{} 个元素 {:?}", window.title().unwrap_or_default(), elements.len(), elements.iter().take(5).collect::<Vec<_>>());
      found |= !elements.is_empty();
    }
    assert!(found, "没有一个窗口能列出元素");
  }
}
