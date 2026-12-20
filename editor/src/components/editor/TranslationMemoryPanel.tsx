import { useId, useState } from "react";
import type { StoryLanguage } from "../../../../shared/cartridge/storyTranslations";
import type { TranslationRow } from "./storyTranslation";

export function TranslationMemory({ matches, language, blocked, onFill, inline = false }: {
  matches: TranslationRow[]; language: StoryLanguage; blocked: boolean; inline?: boolean; onFill: (text: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(5);
  return <section className="tw-history tw-memory">
    <button type="button" className="tw-history-toggle" aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>翻译记忆 · {matches.length}<span aria-hidden="true">⌄</span></button>
    <div id={id} className="tw-fold" data-open={open} ref={el => { if (el) el.inert = !open; }}>
      <div>{matches.slice(0, limit).map(item => {
        const text = item.original.translations!.entries[language]!.text;
        return <article key={item.id}>
          <small>{item.scene} · {item.speaker} · {item.position}</small>
          <p lang={language}>{text}</p>
          <button type="button" disabled={blocked} onClick={() => { if (inline) setOpen(false); onFill(text); }}>{inline ? "对照此译法" : "填入候选"}</button>
        </article>;
      })}
      {matches.length > limit && <button type="button" onClick={() => setLimit(n => n + 5)}>更多译法</button>}</div>
    </div>
  </section>;
}
