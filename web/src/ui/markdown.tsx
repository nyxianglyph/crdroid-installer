// The small part of Markdown that release notes use: paragraphs, headings,
// "-", "*" and "•" lists, **bold**, `code`, [text](url) and bare links.
// Builds elements, never HTML strings, so notes cannot inject markup.
import type { ComponentChildren } from "preact";

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s)]+)/g;

function inline(text: string): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const t = m[0];
    if (m.index! > last) out.push(text.slice(last, m.index));
    if (t.startsWith("**")) out.push(<strong>{t.slice(2, -2)}</strong>);
    else if (t.startsWith("`")) out.push(<code>{t.slice(1, -1)}</code>);
    else if (t.startsWith("[")) {
      const [, label, href] = /^\[([^\]]+)\]\((.+)\)$/.exec(t)!;
      out.push(
        <a href={href} target="_blank" rel="noopener">
          {label}
        </a>,
      );
    } else {
      // a full stop or comma after a bare link is not part of it
      const url = t.replace(/[.,;:!?]+$/, "");
      out.push(
        <a href={url} target="_blank" rel="noopener">
          {url}
        </a>,
      );
      if (url.length < t.length) out.push(t.slice(url.length));
    }
    last = m.index! + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown(props: { text: string; class?: string }) {
  const blocks: ComponentChildren[] = [];
  let list: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push(<p>{inline(para.join(" "))}</p>);
    if (list.length)
      blocks.push(
        <ul>
          {list.map((l) => (
            <li>{inline(l)}</li>
          ))}
        </ul>,
      );
    para = [];
    list = [];
  };
  for (const raw of props.text.split(/\r?\n/)) {
    const line = raw.trim();
    const item = /^(?:[-*•])\s+(.*)$/.exec(line);
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    const boldHead = /^\*\*([^*]+)\*\*:?$/.exec(line);
    if (!line) flush();
    else if (item) {
      if (para.length) {
        const p = para;
        para = [];
        blocks.push(<p>{inline(p.join(" "))}</p>);
      }
      list.push(item[1]!);
    } else if (head || boldHead) {
      flush();
      blocks.push(<h4>{inline((head ?? boldHead)![1]!)}</h4>);
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return <div class={props.class}>{blocks}</div>;
}
