import { useGameText } from './gameText';
import { useLayoutEffect, useRef } from "react";
import { usePresentedLines } from '../../store/storyLanguage';
import { useRuntimeStore } from "../../store/runtimeStore";
import { useUILayoutStyle } from "../../uiSkin/uiSkinRuntime";
import { UILayoutOpacitySurface } from "../../uiSkin/UILayoutOpacitySurface";
import { EmptyState } from "../common/EmptyState";
import { RenpyMenuFrame } from "./RenpyMenuFrame";

export function HistoryScreen() {
  const ui = useGameText();
  const history = usePresentedLines(useRuntimeStore((state) => state.engineState.history));
  const listLayout = useUILayoutStyle("history", "history_list");
  const latest = useRef<HTMLElement>(null);
  const hasHistory = history.length > 0;
  const inHistory = useRuntimeStore(state => state.screen === "history");

  // Position once on entry, not on rerenders while the reader scrolls back.
  useLayoutEffect(() => {
    if (!inHistory || !hasHistory) return;
    const list = latest.current?.closest<HTMLElement>(".history-list");
    if (list) list.scrollTop = list.scrollHeight;
  }, [inHistory, hasHistory]);

  return (
    <RenpyMenuFrame activeScreen="history" className="screen-panel">
      <header><h2>{ui("历史对话")}</h2></header>
      <UILayoutOpacitySurface className="history-list ui-layouted" style={listLayout.style} presentationComponent={listLayout.component}>
        {history.length === 0 ? <EmptyState title={ui("暂无历史")} description={ui("推进剧情后，对话记录会出现在这里。")} /> : history.map((entry, index) => (
          <article ref={index === history.length - 1 ? latest : undefined} key={entry.id}>
            <span>{entry.scene_title}{entry.speaker === "" ? "" : ` / ${entry.speaker ?? ui("旁白")}`}</span>
            {entry.text.split('\f').map((part, partIndex) => <p key={partIndex}>{part}</p>)}
          </article>
        ))}
      </UILayoutOpacitySurface>
    </RenpyMenuFrame>
  );
}
