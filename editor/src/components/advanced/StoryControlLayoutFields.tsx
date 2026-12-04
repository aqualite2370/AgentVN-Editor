import { useState } from "react";
import { nanoid } from "nanoid";
import {
  DEFAULT_STORY_GROUP, storyControlGroupLabel, type StoryControlCatalog, type StoryControlDefinition, type StoryControlGroup,
} from "../../../../shared/cartridge/storyControls";
import { RichSelect } from "../common/RichSelect";
import { StoryControlImages } from "../command-editors/StoryControlCommandEditor";
import { StateUpdateCommandEditor } from "../command-editors/StateUpdateCommandEditor";

export function StoryControlGroups({ catalog, onChange, references }: {
  catalog: StoryControlCatalog;
  onChange: (catalog: StoryControlCatalog) => void;
  references: (id: string, group: boolean) => string[];
}) {
  const [selected, select] = useState(DEFAULT_STORY_GROUP);
  const [issues, setIssues] = useState<string[]>([]);
  const [newMode, setNewMode] = useState<NonNullable<StoryControlGroup["mode"]>>("exclusive");
  const group = catalog.groups.find(item => item.id === selected) ?? catalog.groups[0];
  const members = catalog.controls.filter(control => control.groupId === group.id);
  function remove() {
    const blocked = references(group.id, true);
    if (blocked.length) { setIssues(blocked); return; }
    if (members.length && !window.confirm(`删除「${group.name}」并将 ${members.length} 个控件移到默认组？`)) return;
    onChange({
      groups: catalog.groups.filter(item => item.id !== group.id),
      controls: catalog.controls.map(control => control.groupId === group.id ? { ...control, groupId: DEFAULT_STORY_GROUP } : control),
    });
    select(DEFAULT_STORY_GROUP);
  }
  return <details className="runtime-layout-fieldset">
    <summary>剧情控件分组</summary>
    <RichSelect helpKey="layout.storyControl.manageGroup" ariaLabel="管理控件组" searchLabel="搜索控件组" value={group.id}
      options={catalog.groups.map(item => ({ value: item.id, label: storyControlGroupLabel(item) }))}
      onChange={id => { select(id); setIssues([]); }} />
    <label>分组名称<input maxLength={120} value={group.name}
      onChange={event => onChange({ ...catalog, groups: catalog.groups.map(item => item.id === group.id
        ? { ...item, name: event.target.value } : item) })} /></label>
    <p>{members.length ? members.map(control => control.name).join("、") : "组内暂无控件"}</p>
    <div className="runtime-layout-add-component-actions">
      <select aria-label="新组显示方式" data-help-key="layout.storyControl.groupMode" value={newMode} onChange={event => setNewMode(event.target.value === "overlay" ? "overlay" : "exclusive")}>
        <option value="exclusive">互斥组</option>
        <option value="overlay">同屏组</option>
      </select>
      <button data-help-key="layout.storyControl.addGroup" type="button" className="runtime-layout-add-component" disabled={catalog.groups.length >= 128} onClick={() => {
        const id = `group_${nanoid(10)}`;
        onChange({ ...catalog, groups: [...catalog.groups, { id, name: "新控件组", mode: newMode }] });
        select(id);
        setIssues([]);
      }}>新建组</button>
      {group.id !== DEFAULT_STORY_GROUP && <button type="button" className="runtime-layout-add-component" data-help-key="layout.storyControl.groupDelete" onClick={remove}>删除组</button>}
    </div>
    {issues.length > 0 && <div role="alert">仍有事件引用此组<ul>{issues.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
  </details>;
}

export function StoryControlLayoutFields({ control, catalog, onChange, onDelete, references }: {
  control: StoryControlDefinition;
  catalog: StoryControlCatalog;
  onChange: (control: StoryControlDefinition) => void;
  onDelete: () => void;
  references: (id: string, group: boolean) => string[];
}) {
  const [issues, setIssues] = useState<string[]>([]);
  return <>
    <details className="runtime-layout-fieldset" open>
      <summary>内容与外观</summary>
      <label>控件名称<input data-help-key="layout.storyControl.name" maxLength={120} value={control.name}
        onChange={event => onChange({ ...control, name: event.target.value })} /></label>
      <label>所属组<RichSelect ariaLabel="所属组" searchLabel="搜索所属组" helpKey="layout.storyControl.group" value={control.groupId}
        options={catalog.groups.map(group => ({ value: group.id, label: storyControlGroupLabel(group) }))}
        onChange={groupId => onChange({ ...control, groupId })} /></label>
      <label>默认文字<textarea data-help-key="layout.storyControl.defaultText" maxLength={4000} value={control.content?.text ?? ""}
        onChange={event => onChange({ ...control, content: { ...control.content, text: event.target.value } })} /></label>
      <StoryControlImages content={control.content} onChange={content => onChange({ ...control, content })} />
    </details>
    <details className="runtime-layout-fieldset">
      <summary>点击交互</summary>
      <label><input data-help-key="layout.storyControl.allowClick" type="checkbox" checked={Boolean(control.click)} onChange={event => {
        onChange({ ...control, ariaLabel: control.ariaLabel || control.name,
          click: event.target.checked ? { key: "flag", operation: "set", value: true, value_type: "boolean" } : undefined });
      }} />允许点击写入变量</label>
      {control.click && <>
        <label>交互名称<input data-help-key="layout.storyControl.accessibleName" maxLength={120} value={control.ariaLabel ?? ""}
          onChange={event => onChange({ ...control, ariaLabel: event.target.value })} /></label>
        <StateUpdateCommandEditor command={{ type: "state_update", ...control.click }}
          onChange={({ key, operation, value, value_type }) => onChange({ ...control, click: { key, operation, value, value_type } })} />
      </>}
    </details>
    <button type="button" className="runtime-layout-add-component" data-help-key="layout.storyControl.delete" onClick={() => {
      const blocked = references(control.id, false);
      if (blocked.length) setIssues(blocked);
      else if (window.confirm(`删除控件「${control.name}」？`)) onDelete();
    }}>删除控件</button>
    {issues.length > 0 && <div role="alert">仍有事件引用此控件<ul>{issues.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
  </>;
}
