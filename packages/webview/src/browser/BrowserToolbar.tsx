import type { RefObject } from "react";
import { ArrowLeft, ArrowRight, Hand, RotateCw } from "lucide-react";
import { browserApi } from "./browserApi";

export interface BrowserToolbarProps {
  address: string;
  addressInputRef: RefObject<HTMLInputElement | null>;
  onAddressChange(value: string): void;
  takeover: boolean;
  onToggleTakeover(): void;
}

export function BrowserToolbar({
  address,
  addressInputRef,
  onAddressChange,
  takeover,
  onToggleTakeover,
}: BrowserToolbarProps) {
  return (
    <div className="browser-toolbar">
      <button
        type="button"
        className="browser-nav-btn"
        title="后退"
        aria-label="后退"
        onClick={() => browserApi.postMessage({ type: "back" })}
      >
        <ArrowLeft size={14} />
      </button>
      <button
        type="button"
        className="browser-nav-btn"
        title="前进"
        aria-label="前进"
        onClick={() => browserApi.postMessage({ type: "forward" })}
      >
        <ArrowRight size={14} />
      </button>
      <button
        type="button"
        className="browser-nav-btn"
        title="刷新"
        aria-label="刷新页面"
        onClick={() => browserApi.postMessage({ type: "reload" })}
      >
        <RotateCw size={14} />
      </button>
      <form
        className="browser-address-form"
        onSubmit={(event) => {
          event.preventDefault();
          const target = address.trim();
          if (!target) {
            return;
          }
          browserApi.postMessage({ type: "navigate", url: target });
          addressInputRef.current?.blur();
        }}
      >
        <input
          ref={addressInputRef}
          className="browser-address"
          value={address}
          onChange={(event) => onAddressChange(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          placeholder="输入网址后回车，如 example.com"
          spellCheck={false}
          aria-label="地址栏"
        />
      </form>
      <button
        type="button"
        className={`browser-takeover-btn${takeover ? " active" : ""}`}
        title={takeover ? "交还控制权" : "人工接管鼠标和键盘"}
        aria-label={takeover ? "交还控制权" : "人工接管"}
        onClick={onToggleTakeover}
      >
        <Hand size={13} />
        <span>{takeover ? "交还" : "接管"}</span>
      </button>
    </div>
  );
}
