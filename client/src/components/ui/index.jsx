// 3.0 基础组件：Button / Chip / Input / Select / Textarea / Field / Switch / Tabs / Segmented / Card / Banner / Modal。
// 样式对齐 docs/prototypes/3.0 原型，见同目录 ui.css。页面不再各自手写按钮、输入框、Tab 与弹窗样式。
import { useEffect, useId, useRef } from 'react';
import { Link, NavLink } from 'react-router';
import './ui.css';

const cx = (...parts) => parts.filter(Boolean).join(' ');

/* ── Button ─────────────────────────────────────────── */

/**
 * 按钮。传 `to` 时渲染为路由链接，外观不变。
 * @param {Object} props
 * @param {'default'|'primary'|'danger'|'link'|'danger-link'} [props.variant]  danger-link：红色文字按钮（行内「删除」）
 * @param {'md'|'sm'} [props.size]
 * @param {boolean} [props.block]       占满整行
 * @param {string} [props.to]           路由地址（渲染为 Link）
 * @param {import('react').ReactNode} [props.icon] 文字前的图标
 */
export function Button({ variant = 'default', size = 'md', block = false, to, icon, className, children, type = 'button', ...rest }) {
  const classes = cx(
    'ui-btn',
    variant === 'primary' && 'ui-btn-primary',
    variant === 'danger' && 'ui-btn-danger',
    (variant === 'link' || variant === 'danger-link') && 'ui-btn-link',
    variant === 'danger-link' && 'ui-btn-link-danger',
    size === 'sm' && 'ui-btn-sm',
    block && 'ui-btn-block',
    className,
  );
  const content = <>{icon}{children}</>;
  if (to) return <Link to={to} className={classes} {...rest}>{content}</Link>;
  return <button type={type} className={classes} {...rest}>{content}</button>;
}

/* ── Chip ───────────────────────────────────────────── */

/**
 * 状态 / 分类标签。
 * @param {'gray'|'neutral'|'brand'|'success'|'warning'|'danger'} [props.tone]
 * @param {boolean} [props.dot]  前置圆点
 * @param {()=>void} [props.onClick] 提供则渲染为可点击的按钮
 */
export function Chip({ tone = 'gray', dot = false, onClick, className, children, ...rest }) {
  const classes = cx('ui-chip', tone !== 'gray' && `ui-chip-${tone}`, onClick && 'ui-chip-button', className);
  const content = <>{dot && <span className="ui-chip-dot" aria-hidden="true" />}{children}</>;
  // 可点击的标签（如「2 条待确认」跳转）渲染为按钮，保证键盘可达
  if (onClick) return <button type="button" className={classes} onClick={onClick} {...rest}>{content}</button>;
  return <span className={classes} {...rest}>{content}</span>;
}

/* ── 表单控件 ───────────────────────────────────────── */

const inputClass = (size, block, className) => cx('ui-input', size === 'sm' && 'ui-input-sm', block && 'ui-input-block', className);

/** 文本输入框。`invalid` 时边框变红并设置 aria-invalid。 */
export function Input({ size = 'md', block = false, invalid = false, className, ...rest }) {
  return <input className={inputClass(size, block, className)} aria-invalid={invalid || undefined} {...rest} />;
}

/** 下拉框。可传 `options=[{value,label}]`，也可直接写 <option> 子元素。 */
export function Select({ size = 'md', block = false, invalid = false, options, className, children, ...rest }) {
  return (
    <select className={inputClass(size, block, className)} aria-invalid={invalid || undefined} {...rest}>
      {options ? options.map(option => <option key={option.value} value={option.value}>{option.label}</option>) : children}
    </select>
  );
}

/** 多行输入框。 */
export function Textarea({ block = true, invalid = false, className, ...rest }) {
  return <textarea className={inputClass('md', block, className)} aria-invalid={invalid || undefined} {...rest} />;
}

/**
 * 表单字段：标签 + 控件 + 提示 / 错误。
 * children 可以是函数 `(id) => <Input id={id} />`，用来把 label 与控件关联起来；
 * 也可以直接传元素并自行指定 `htmlFor`。
 */
export function Field({ label, htmlFor, required = false, hint, error, className, children }) {
  const autoId = useId();
  const id = htmlFor || autoId;
  return (
    <div className={cx('ui-field', className)}>
      {label && (
        <label className="ui-field-label" htmlFor={id}>
          {label}
          {required && <span className="ui-field-required" aria-hidden="true">*</span>}
        </label>
      )}
      {typeof children === 'function' ? children(id) : children}
      {error ? <div className="ui-field-error" role="alert">{error}</div> : hint ? <div className="ui-field-hint">{hint}</div> : null}
    </div>
  );
}

/** 开关。语义上是 checkbox（role="switch"），`onChange(checked)` 直接回传布尔值。 */
export function Switch({ checked, onChange, disabled = false, label, className, ...rest }) {
  return (
    <label className={cx('ui-switch', disabled && 'ui-switch-disabled', className)} title={rest.title}>
      <input
        type="checkbox"
        role="switch"
        checked={Boolean(checked)}
        disabled={disabled}
        aria-label={label}
        onChange={event => onChange?.(event.target.checked)}
        {...rest}
      />
      <span className="ui-switch-track" aria-hidden="true" />
    </label>
  );
}

/* ── Tabs / Segmented ───────────────────────────────── */

/**
 * 页面级 Tab（下划线样式）。两种用法：
 *   - 路由 Tab：item 带 `to`，渲染 NavLink，激活态由路由决定；
 *   - 状态 Tab：传 value + onChange，渲染 role="tab" 按钮。
 * item 可带 `attrs`（如 data-testid / data-tab），原样加在 Tab 元素上。
 * @param {{ items: Array<{key:string,label:import('react').ReactNode,to?:string,attrs?:Object}>,
 *           value?: string, onChange?: (key:string)=>void, label?: string, className?: string }} props
 */
export function Tabs({ items, value, onChange, label, className }) {
  const routed = items.some(item => item.to);
  // 路由 Tab 是导航地标（nav）；状态 Tab 是 tablist
  const Wrapper = routed ? 'nav' : 'div';
  return (
    <Wrapper className={cx('ui-tabs', className)} role={routed ? undefined : 'tablist'} aria-label={label}>
      {items.map(item => (item.to ? (
        <NavLink
          key={item.key}
          to={item.to}
          end={item.end}
          className={({ isActive }) => cx('ui-tab', isActive && 'is-active')}
          {...item.attrs}
        >
          {item.label}
        </NavLink>
      ) : (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={item.key === value}
          className={cx('ui-tab', item.key === value && 'is-active')}
          onClick={() => onChange?.(item.key)}
          {...item.attrs}
        >
          {item.label}
        </button>
      )))}
    </Wrapper>
  );
}

/**
 * 分段切换（灰底胶囊）：子视图、筛选。默认 role="tablist"；用于筛选时可传 role="group"。
 * @param {{ items: Array<{key:string,label:import('react').ReactNode,attrs?:Object}>,
 *           value: string, onChange: (key:string)=>void, label?: string, role?: 'tablist'|'group' }} props
 */
export function Segmented({ items, value, onChange, label, role = 'tablist', className }) {
  const isTabs = role === 'tablist';
  return (
    <div className={cx('ui-seg', className)} role={role} aria-label={label}>
      {items.map(item => (
        <button
          key={item.key}
          type="button"
          role={isTabs ? 'tab' : undefined}
          aria-selected={isTabs ? item.key === value : undefined}
          aria-pressed={isTabs ? undefined : item.key === value}
          className={cx('ui-seg-btn', item.key === value && 'is-active')}
          onClick={() => onChange(item.key)}
          {...item.attrs}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/* ── Card ───────────────────────────────────────────── */

/**
 * 卡片。传 title 时渲染标题栏（标题 / 副标题 / 右侧 extra）。
 * `bodyPadding=false` 用于内部直接放表格（DataTable variant="plain"）的卡片；
 * `bodyClassName` 放内容区的布局类（如 space-y-4、flex gap-3）；`as="form"` 时其余属性（onSubmit 等）加在外层。
 */
export function Card({ title, subtitle, extra, bodyPadding = true, bodyClassName, as: Tag = 'section', className, children, ...rest }) {
  return (
    <Tag className={cx('ui-card', className)} {...rest}>
      {(title || extra) && (
        <div className="ui-card-head">
          {title && <h2 className="ui-card-title">{title}</h2>}
          {subtitle && <span className="ui-card-sub">{subtitle}</span>}
          {extra && <div className="ui-card-extra">{extra}</div>}
        </div>
      )}
      {bodyPadding || bodyClassName
        ? <div className={cx(bodyPadding && 'ui-card-body', bodyClassName)}>{children}</div>
        : children}
    </Tag>
  );
}

/* ── Banner ─────────────────────────────────────────── */

/**
 * 页面内横幅提示。
 * @param {'info'|'warning'|'danger'|'success'} [props.tone]
 */
export function Banner({ tone = 'info', title, icon, action, className, children, ...rest }) {
  return (
    <div
      className={cx('ui-banner', `ui-banner-${tone}`, className)}
      role={tone === 'danger' ? 'alert' : 'status'}
      {...rest}
    >
      {icon}
      <div className="ui-banner-body">
        {title && <div className="ui-banner-title">{title}</div>}
        {children}
      </div>
      {action}
    </div>
  );
}

/* ── Modal ──────────────────────────────────────────── */

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 弹窗：由调用方条件渲染（挂载即打开）。
 * - Esc、点遮罩、右上角 × 都会调用 onClose（`dismissible=false` 时只保留显式按钮）；
 * - 打开时聚焦带 autoFocus / data-autofocus 的元素，否则第一个可聚焦元素，Tab 键在弹窗内循环，关闭后焦点回到打开前的元素；
 * - 传 onSubmit 时整个弹窗渲染为 <form noValidate>，底部按钮可直接用 type="submit"。
 * @param {{ title: import('react').ReactNode, onClose: ()=>void, footer?: import('react').ReactNode,
 *           width?: number, onSubmit?: (e:Event)=>void, dismissible?: boolean }} props
 */
export function Modal({ title, onClose, footer, width = 600, onSubmit, dismissible = true, className, children, ...rest }) {
  const panelRef = useRef(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  useEffect(() => {
    const previous = document.activeElement;
    const panel = panelRef.current;
    // 子元素用了 React 的 autoFocus 时焦点已在弹窗内（React 不输出 autofocus 属性），不再移动；
    // 否则优先 data-autofocus，再取第一个非「关闭」的可聚焦元素。
    if (panel && !panel.contains(document.activeElement)) {
      const candidates = [...panel.querySelectorAll(FOCUSABLE)].filter(node => !node.classList.contains('ui-modal-close'));
      (panel.querySelector('[data-autofocus]') || candidates[0] || panel).focus();
    }

    const onKeyDown = (event) => {
      if (event.key === 'Escape' && dismissible) {
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== 'Tab' || !panel) return;
      const nodes = [...panel.querySelectorAll(FOCUSABLE)];
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (previous && typeof previous.focus === 'function') previous.focus();
    };
  }, [dismissible]);

  const Panel = onSubmit ? 'form' : 'div';
  return (
    <div className="ui-mask" onMouseDown={event => { if (dismissible && event.target === event.currentTarget) onClose?.(); }}>
      <Panel
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cx('ui-modal', className)}
        style={{ width }}
        onSubmit={onSubmit}
        noValidate={onSubmit ? true : undefined}
        {...rest}
      >
        <div className="ui-modal-head">
          <h2 id={titleId} className="ui-modal-title">{title}</h2>
          {dismissible && (
            <button type="button" className="ui-modal-close" aria-label="关闭" onClick={onClose}>×</button>
          )}
        </div>
        <div className="ui-modal-body">{children}</div>
        {footer && <div className="ui-modal-foot">{footer}</div>}
      </Panel>
    </div>
  );
}
