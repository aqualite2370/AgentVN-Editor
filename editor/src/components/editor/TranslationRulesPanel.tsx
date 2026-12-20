import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useProjectStore } from '../../store/projectStore';
import { resolveRules, voiceKey, type TranslationRules } from '../../utils/translationRules';
import { storyLanguages, type StoryLanguage } from '../../../../shared/cartridge/storyTranslations';

export function TranslationRulesPanel({ language, actor, speaker, task, intent, onIntent, disabled, inline }: {
  language: StoryLanguage; actor?: string; speaker: string; task?: string; intent: string;
  onIntent: (value: string) => void; disabled: boolean; inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rules = useProjectStore(s => s.settings.translationRules);
  const key = actor ? voiceKey(language, actor) : '';
  const effective = resolveRules(rules, language, actor, task, intent);
  const count = Object.values(effective).filter(Boolean).length;
  function update(patch: TranslationRules) {
    if (!disabled) useProjectStore.getState().setTranslationRules({ ...rules, ...patch });
  }
  function field(label: string, value: string | undefined, placeholder: string, change: (v: string) => void) {
    return <div className="tw-rule-field"><label>{label}
      <input aria-label={label} type="text" value={value ?? ''} disabled={disabled} placeholder={placeholder}
        maxLength={600} onChange={e => change(e.currentTarget.value)}/></label>
      {!!value && <button type="button" disabled={disabled} aria-label={'清除' + label} onClick={() => change('')}>{label === '工程术语' ? '清空' : '恢复继承'}</button>}
    </div>;
  }
  return <section className="tw-rules" data-inline={!!inline}>
    <button type="button" aria-expanded={open} className="tw-rules-toggle" onClick={() => setOpen(!open)}>
      <span>翻译规则</span>{!!count && <small>{count} 项生效</small>}<ChevronDown size={14}/>
    </button>
    <div className="tw-fold" data-open={open} ref={el => { if (el) el.inert = !open; }}><div>
      {open && <div className="tw-rule-list">
        {field('工程术语', rules?.project, '世界观、专有名词与固定译法', project => update({ project }))}
        {field(storyLanguages[language] + '习惯', rules?.locales?.[language], '地区、敬语与断行', v => update({ locales: { ...rules?.locales, [language]: v } }))}
        {actor && field(speaker + ' · 口吻', rules?.voices?.[key], '称谓、语气与示例', v => update({ voices: { ...rules?.voices, [key]: v } }))}
        {effective.task && <small>本次任务 · {effective.task}</small>}
        {field('仅本句', intent, '临时要求，优先于以上规则', onIntent)}
        <small>除临时要求与任务偏好外，随工程保存。</small>
      </div>}
    </div></div>
  </section>;
}
