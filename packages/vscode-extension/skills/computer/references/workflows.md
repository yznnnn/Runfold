# 电脑桌面控制典型工作流

> 所有坐标都来自最近一次 `computer_screenshot` 或窗口截图，不要凭记忆复用窗口移动前的像素坐标。

## 1. 桌面软件表单填写

适用：自绘或传统 Win32 表单、没有 CLI/配置接口的设置页。

1. `computer_list_windows`（用 `app` 过滤软件名）拿到 `pid`、`window_id`。
2. `computer_bring_to_front`（`target: { kind: "window", pid, window_id }`）。
3. `computer_window_state`（传完整 `target`，必要时加 `query` 缩小范围）：
   - 若输入框行带可用 `element_token`：优先用 `computer_set_value` 设值，或 `computer_click(element_token)` 聚焦后 `computer_type_text(text)`。
   - 若自绘控件没有可用 UIA token（树里只有大 Pane）：回到截图坐标模式。
4. 截图坐标模式：调用 `computer_screenshot` 看全屏，确认目标控件中心点像素；调用 `computer_click({ x, y, capture_id })` 聚焦 → `computer_type_text({ text })` 输入。多个输入框之间优先 `computer_press_key({ key: "tab" })` 顺序跳转，减少坐标点击次数。
5. 每填完关键区域或提交前截图核对一次值是否落在正确输入框（注意不要把后续字符打进其他窗口）。
6. 最终「提交 / 保存 / 确认」按钮按 Skill 安全清单判断是否需要先请用户确认；点击后再次截图确认弹窗或结果页已出现。

## 2. 软件安装向导（无静默参数时）

0. 先确认是否真有必要走 GUI：官方 MSI/EXE 支持 `/S` 或 `winget install --silent --scope user` 时优先命令行。
1. 用 `run_command` 启动安装器（普通用户权限启动；不要主动加 `runas` 制造 UAC）。
2. 轮询一次 `computer_list_windows` 找到向导窗口（不要在循环里高频猛查）。
3. 每一页向导单独处理：
   - `computer_window_state` 读按钮 `element_token`（「下一步」「我同意」「安装」「完成」）。
   - 需要勾选许可协议复选框时先核对文本，点击复选框 token，再点「下一步」。
   - 安装路径页：优先确认默认路径；如用户指定了目录用 `computer_set_value` 写入目标目录。
   - **进度条阶段不要狂点**：安装中按钮可能置灰，等几秒后重新 `computer_window_state`（`since: "latest"` 或带 `query`）看按钮是否恢复可用。
4. 出现 UAC 提权弹窗（向导卡住、屏幕变暗或截图全黑）：停止所有点击，告知用户手动确认 UAC，等用户确认后再继续（见 `safety-and-recovery.md`）。
5. 结束页取消不需要的「开机启动」「立即安装附加软件」勾选后再点完成。

## 3. 输入法与中文混合文本

- 优先 `computer_set_value(element_token, value)`：直接写入控件文本，完全绕过当前中文/英文输入法状态，不会产生拼音候选串或把中文输进英文状态。
- 必须用 `computer_type_text` 时：
  - 先用 `computer_click` 点击目标输入框并截图确认光标已在框内、焦点窗口正确。
  - `computer_type_text({ text: "中文 mixed English 123" })`：驱动按文本字符发送，不依赖候选词上屏；但如果系统处于中文输入法全角标点状态，标点符号形态可能被输入法接管，重要路径/代码文本建议用 `set_value` 或先按 `Shift` 切英文再输入。
  - 长文本输入后立刻截图核对首尾字符；发现漏字或串窗口时停止继续输入，重新聚焦后再处理。

## 4. 元素 token 与坐标怎么选

| 情况 | 推荐方式 | 原因 |
| --- | --- | --- |
| UIA 树里有明确按钮/输入框 token | `element_token` | 不怕窗口缩放、遮挡、位置微调 |
| 标准 Win32 / WPF / WinUI 对话框按钮 | `element_token`（或 `set_value`） | 回执可带 `effect` 校验，失败原因明确 |
| 自绘游戏/画布/无 UIA 节点区域 | `computer_screenshot` + `x,y`（桌面 target + `capture_id`） | UIA 只有整块 Pane，只能靠像素坐标 |
| 一次输入多个已知输入框 | 小批次 `computer_run_steps`（≤8 步，混合 `set_value` / `press_key`） | 减少往返模型轮次；批后默认带观察 |

## 5. 多显示器与窗口局部坐标

- 默认优先使用主桌面 `{ kind: "desktop", display_id: "primary" }` 和全屏 `computer_screenshot` 坐标，坐标空间最统一。
- 如确实要用窗口局部坐标（例如窗口截图上的相对位置），`target` 传 `{ kind: "window", pid, window_id }`，`x,y` 以该窗口 `computer_window_state` 返回图像的像素为准，并注意窗口是否最大化/缩放改变。
