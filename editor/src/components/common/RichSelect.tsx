import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { GlassSelectionGroup } from "./GlassSelectionGroup";
import { readViewportMetrics, subscribeToViewportChanges } from "../../utils/viewportMetrics";

export interface RichSelectOption<T extends string = string> {
  value: T;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}

interface RichSelectPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: "top" | "bottom";
}

export function RichSelect<T extends string>({
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
  helpKey,
  helpTitle,
  helpText,
  placeholder = "请选择",
  variant = "default",
  className,
  portalContainer,
  searchLabel,
  menuMinWidth,
}: {
  value: T;
  options: ReadonlyArray<RichSelectOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  ariaLabel?: string;
  helpKey?: string;
  helpTitle?: string;
  helpText?: string;
  placeholder?: string;
  variant?: "default" | "compact" | "hero";
  className?: string;
  /** A modal may keep its popup inside its input-owned portal layer. */
  portalContainer?: HTMLElement | null;
  searchLabel?: string;
  menuMinWidth?: number;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filteredOptions = useMemo(() => {
    const tokens = query.trim().normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
    if (!searchLabel || !tokens.length) return options;
    return options.filter(option => {
      const label = typeof option.label === "string" ? option.label : option.value;
      const normalized = label.normalize("NFKC").toLowerCase();
      return tokens.every(token => normalized.includes(token));
    });
  }, [options, query, searchLabel]);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const filteredSelectedIndex = filteredOptions.findIndex((option) => option.value === value);
  const enabledIndexes = useMemo(() => filteredOptions.flatMap((option, index) => option.disabled ? [] : [index]), [filteredOptions]);
  const [activeIndex, setActiveIndex] = useState(() => selectedIndex >= 0 ? selectedIndex : enabledIndexes[0] ?? -1);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const [position, setPosition] = useState<RichSelectPosition>({
    top: 0,
    left: 0,
    width: 220,
    maxHeight: 320,
    placement: "bottom",
  });

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const gap = 8;
    const viewportGap = 12;
    const minWidth = menuMinWidth ?? (variant === "hero" ? 280 : 180);
    const width = Math.max(rect.width, minWidth);
    const viewport = readViewportMetrics();
    const belowSpace = viewport.bottom - rect.bottom - viewportGap;
    const aboveSpace = rect.top - viewport.top - viewportGap;
    const placement: RichSelectPosition["placement"] = belowSpace < 220 && aboveSpace > belowSpace ? "top" : "bottom";
    const available = Math.max(1, placement === "top" ? aboveSpace : belowSpace);
    const maxHeight = Math.max(1, Math.min(320, available - gap));
    const top = placement === "bottom" ? Math.min(viewport.bottom - viewportGap - maxHeight, rect.bottom + gap) : undefined;
    const bottom = placement === "top" ? Math.max(viewportGap, viewport.bottom - rect.top + gap) : undefined;
    const left = Math.min(
      Math.max(viewport.left + viewportGap, rect.left),
      Math.max(viewport.left + viewportGap, viewport.right - width - viewportGap),
    );

    setPosition({ top, bottom, left, width, maxHeight, placement });
  }, [menuMinWidth, variant]);

  useEffect(() => setMounted(true), []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition, filteredOptions.length]);

  useLayoutEffect(() => {
    if (isOpen && searchLabel) searchRef.current?.focus({ preventScroll: true });
  }, [isOpen, searchLabel]);

  useEffect(() => {
    if (!isOpen) return;

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || listboxRef.current?.contains(target) || searchRef.current?.contains(target)) return;
      setIsOpen(false);
      setQuery("");
    }

    function handleViewportChange() {
      updatePosition();
    }

    document.addEventListener("pointerdown", handlePointerDown);
    const unsubscribeViewport = subscribeToViewportChanges(handleViewportChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      unsubscribeViewport();
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    setActiveIndex(current => enabledIndexes.includes(filteredSelectedIndex)
      ? filteredSelectedIndex : enabledIndexes.includes(current) ? current : enabledIndexes[0] ?? -1);
  }, [enabledIndexes, filteredSelectedIndex]);

  useLayoutEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    const option = document.getElementById(`${id}-option-${activeIndex}`);
    const viewport = option?.closest<HTMLElement>(".glass-selection-viewport");
    if (!option || !viewport) return;
    const viewportRect = viewport.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();
    if (optionRect.top < viewportRect.top) {
      viewport.scrollTop -= viewportRect.top - optionRect.top;
    } else if (optionRect.bottom > viewportRect.bottom) {
      viewport.scrollTop += optionRect.bottom - viewportRect.bottom;
    }
  }, [activeIndex, id, isOpen]);

  const openListbox = useCallback(() => {
    if (disabled || enabledIndexes.length === 0) return;
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : enabledIndexes[0]);
    setIsOpen(true);
  }, [disabled, enabledIndexes, options, selectedIndex]);

  function moveActive(direction: 1 | -1) {
    if (enabledIndexes.length === 0) return;
    const currentEnabledIndex = enabledIndexes.indexOf(activeIndex);
    const nextPosition = currentEnabledIndex === -1
      ? direction > 0 ? 0 : enabledIndexes.length - 1
      : (currentEnabledIndex + direction + enabledIndexes.length) % enabledIndexes.length;
    setActiveIndex(enabledIndexes[nextPosition]);
  }

  function selectOption(index: number) {
    const option = filteredOptions[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setIsOpen(false);
    setQuery("");
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }

  function toggleListbox() {
    if (isOpen) {
      setIsOpen(false);
      setQuery("");
      return;
    }
    openListbox();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) {
        openListbox();
        return;
      }
      moveActive(event.key === "ArrowDown" ? 1 : -1);
      return;
    }

    if (event.key === "Home" || event.key === "End") {
      if (!isOpen) return;
      event.preventDefault();
      setActiveIndex(event.key === "Home" ? enabledIndexes[0] ?? -1 : enabledIndexes[enabledIndexes.length - 1] ?? -1);
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!isOpen) {
        openListbox();
      } else {
        selectOption(activeIndex);
      }
      return;
    }

    if (event.key === "Escape") {
      if (!isOpen) return;
      event.preventDefault();
      event.stopPropagation();
      setIsOpen(false);
      return;
    }

    if (event.key === "Tab") {
      setIsOpen(false);
    }
  }

  const triggerClasses = [
    "rich-select-trigger",
    `is-${variant}`,
    isOpen ? "is-open" : "",
    selectedOption ? "has-value" : "is-empty",
  ].filter(Boolean).join(" ");
  const rootClasses = ["rich-select", `is-${variant}`, className ?? ""].filter(Boolean).join(" ");
  const listboxId = `${id}-listbox`;
  const popoverClass = `rich-select-popover is-${variant} is-${position.placement}`;
  const popoverStyle = { top: position.top, bottom: position.bottom, left: position.left,
    width: position.width, maxHeight: position.maxHeight };
  const listbox = <GlassSelectionGroup
    ref={listboxRef}
    id={listboxId}
    className={searchLabel ? "rich-select-search-results" : popoverClass}
    role="listbox"
    ariaLabel={ariaLabel}
    selectedKey={value}
    scrollAxis="y"
    revealSelectionOnMeasure={false}
    viewportClassName="rich-select-viewport selection-scroll-region"
    viewportStyle={{ maxHeight: Math.max(0, position.maxHeight - (searchLabel ? 55 : 14)) }}
    style={searchLabel ? undefined : popoverStyle}
    onMouseDown={(event) => event.preventDefault()}
  >
    {filteredOptions.map((option, index) => {
      const isSelected = option.value === value;
      const isActive = index === activeIndex;
      return (
        <button
          id={`${id}-option-${index}`}
          key={option.value}
          type="button"
          tabIndex={searchLabel ? -1 : undefined}
          className={`rich-select-option${isActive ? " is-active" : ""}`}
          role="option"
          aria-selected={isSelected}
          data-glass-selected={isSelected}
          data-glass-active={isActive}
          disabled={option.disabled}
          onPointerMove={event => {
            if (event.pointerType !== "touch" && !option.disabled) setActiveIndex(index);
          }}
          onClick={() => selectOption(index)}
        >
          <span className="rich-select-option-copy">
            <span>{option.label}</span>
            {option.description && <small>{option.description}</small>}
          </span>
          {isSelected && <Check className="rich-select-check" size={15} aria-hidden="true" />}
        </button>
      );
    })}
  </GlassSelectionGroup>;

  return (
    <span className={rootClasses}>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClasses}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={isOpen && activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        data-help-key={helpKey}
        data-help-title={helpTitle}
        data-help={helpText}
        onClick={toggleListbox}
        onKeyDown={handleKeyDown}
      >
        <span className="rich-select-value">
          <span className="rich-select-value-label">{selectedOption?.label ?? placeholder}</span>
          {selectedOption?.description && <small>{selectedOption.description}</small>}
        </span>
        <ChevronDown className="rich-select-chevron" size={16} aria-hidden="true" />
      </button>

      {mounted && isOpen && createPortal(
        searchLabel ? <div className={popoverClass} style={popoverStyle} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) { setIsOpen(false); setQuery(""); }
        }}>
          <input ref={searchRef} type="text" className="rich-select-search"
            aria-label={searchLabel} placeholder={searchLabel} role="combobox" aria-autocomplete="list"
            aria-expanded="true" aria-controls={listboxId}
            aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
            value={query} onChange={event => { setQuery(event.target.value); setActiveIndex(-1); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                moveActive(event.key === "ArrowDown" ? 1 : -1);
              } else if (event.key === "Enter") {
                event.preventDefault();
                selectOption(activeIndex);
              } else if (event.key === "Escape" || event.key === "Tab") {
                if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
                triggerRef.current?.focus({ preventScroll: true });
                setIsOpen(false);
                setQuery("");
              }
            }} />
          {listbox}
          {!filteredOptions.length && <span className="rich-select-search-empty" role="status">没有匹配项</span>}
        </div> : listbox,
        portalContainer ?? document.body,
      )}
    </span>
  );
}
