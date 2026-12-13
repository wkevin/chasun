/**
 * 键盘打开的下拉菜单（状态 / 优先级）。
 *
 * **为什么不用原生 `<select>`**：原生那个只能"聚焦"，没法用键盘**打开**它 ——
 * `showPicker()` 弹出来的是系统菜单，页面收不到按键（Enter 选不中、再按一次 `s`
 * 也关不掉）。这里自己画一个：方向键上下、Enter 选中退出、再按一次 `s` / `p` 退出。
 *
 * 挂在 body 上（portal）、位置用 fixed —— 表格里到处是 overflow / sticky，
 * 绝对定位的菜单会被裁掉（跟 TaskBar 里那个筛选下拉同一个理由）。
 */
import { createPortal } from 'react-dom';

export interface FieldMenuOption {
  value: string;
  label: string;
}

export function TaskFieldMenu({
  title,
  options,
  active,
  left,
  top,
  minWidth,
  onPick,
  onHover,
}: {
  /** 下拉是什么（给读屏软件） */
  title: string;
  options: FieldMenuOption[];
  /** 高亮第几项（方向键移动的那一项） */
  active: number;
  left: number;
  top: number;
  minWidth: number;
  onPick: (value: string) => void;
  onHover: (index: number) => void;
}) {
  return createPortal(
    <ul
      className="task-field-menu"
      style={{ left, top, minWidth }}
      role="listbox"
      aria-label={title}
    >
      {options.map((o, i) => (
        <li key={o.value} role="option" aria-selected={i === active}>
          <button
            type="button"
            className={`task-field-menu-item${i === active ? ' is-active' : ''}`}
            onMouseEnter={() => onHover(i)}
            // 别让 mousedown 把焦点抢走（点了就点，别顺带把别的东西 blur 掉）
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(o.value)}
          >
            {o.label}
          </button>
        </li>
      ))}
    </ul>,
    document.body
  );
}
