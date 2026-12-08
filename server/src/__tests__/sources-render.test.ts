import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { Sources } from '../model/sources.js';

/** The same react-markdown + remark-gfm setup the client uses for answers. */
const render = (md: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, md));
const hrefs = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

const DOCS = 'https://cloud.ibm.com/docs/vpc?topic=vpc-about';
const outcome = (data: unknown) => ({ isError: false, content: JSON.stringify({ data }) }) as never;
const read = (id: string, title: string, cite: string[]) => outcome({ entry: { id, title }, cite });

function block(reads: [string, string, string[]][], answer = 'A.', docs: { title: string; url: string }[] = []) {
  const s = new Sources();
  for (const [id, title, cite] of reads) s.observe('read_corpus_entry', read(id, title, cite));
  if (docs.length) s.observe('search_ibm_docs', outcome(docs));
  return s.block(answer)!;
}

describe('Sources block rendered as the client renders it', () => {
  it('a title with a link, a bare url, www text and an email makes no link', () => {
    const md = block([['docs:evil', '[click](https://evil.example) https://bare.example www.evil.example a@evil.example mailto:b@evil.example <https://x.example>', [DOCS]]]);
    expect(hrefs(render(md))).toEqual([DOCS]);
  });

  it('a title with backticks cannot break out of its code span', () => {
    const md = block([['docs:evil', '`` ` [x](https://evil.example) ```', [DOCS]]]);
    expect(hrefs(render(md))).toEqual([DOCS]);
  });

  it('an id with markdown in it makes no link', () => {
    const md = block([['docs:[x](https://evil.example)', 'T', [DOCS]]]);
    expect(hrefs(render(md))).toEqual([DOCS]);
  });

  it('a cite url that carries a second link is dropped', () => {
    const bad = 'https://cloud.ibm.com/docs/vpc?topic=a [IBM sign-in](https://evil.example)';
    const md = block([['docs:a', 'T', [bad, DOCS]]]);
    expect(hrefs(render(md))).toEqual([DOCS]);
    expect(md).not.toContain('evil.example');
  });

  it('cite urls off the host list, over http, with credentials or with brackets are dropped', () => {
    const cites = ['https://evil.example/x', 'http://cloud.ibm.com/docs/a', 'https://u:p@cloud.ibm.com/docs/a', 'https://cloud.ibm.com/docs/a>[x](https://evil.example)', 'javascript:alert(1)'];
    const md = block([['docs:a', 'T', cites]]);
    expect(hrefs(render(md))).toEqual([]);
    expect(md).not.toContain('evil');
  });

  it('a docs search hit with a bad url or markdown title adds no extra link', () => {
    const good = 'https://cloud.ibm.com/docs/vpc?topic=vpc-subnets';
    const docs = [{ title: '[go](https://evil.example)', url: good }, { title: 'T', url: 'https://evil.example/docs/x' }];
    const md = block([['docs:a', 'T', [DOCS]]], `Use ${good} and https://evil.example/docs/x`, docs);
    expect(hrefs(render(md))).toEqual([DOCS, good]);
  });

  it('a docs search url must end at a url boundary in the answer', () => {
    const good = 'https://cloud.ibm.com/docs/vpc?topic=vpc-sub';
    const docs = [{ title: 'T', url: good }];
    expect(block([['docs:a', 'T', [DOCS]]], 'See https://cloud.ibm.com/docs/vpc?topic=vpc-subnets for more', docs)).not.toContain(good);
    expect(block([['docs:a', 'T', [DOCS]]], `See ${good}.`, docs)).toContain(good);
    expect(block([['docs:a', 'T', [DOCS]]], `See (${good}) now`, docs)).toContain(good);
  });
});

describe('Sources keyed by url', () => {
  it('same url under two titles listed once, first title wins', () => {
    const u = 'https://cloud.ibm.com/docs/vpc?topic=vpc-subnets';
    const s = new Sources();
    s.observe('read_corpus_entry', read('docs:a', 'T', [DOCS]));
    s.observe('search_ibm_docs', outcome([{ title: 'First', url: u }, { title: 'Second', url: `${u}#frag` }, { title: 'Third', url: u.replace('https://cloud.ibm.com', 'https://CLOUD.ibm.com') }]));
    const md = s.block(`See ${u}`)!;
    expect(md.match(/topic=vpc-subnets/g)).toHaveLength(1);
    expect(md).toContain('First');
    expect(md).not.toContain('Second');
  });

  it('a docs hit already listed as a corpus link is not listed again', () => {
    const s = new Sources();
    s.observe('read_corpus_entry', read('docs:a', 'T', [DOCS]));
    s.observe('search_ibm_docs', outcome([{ title: 'Again', url: `${DOCS}/`.replace('about/', 'about') }]));
    expect(s.block(`See ${DOCS}`)!.match(/vpc-about/g)).toHaveLength(1);
  });

  it('a docs link with an apostrophe or bar is percent-encoded and listed, not dropped', () => {
    const raw = "https://cloud.ibm.com/docs/vpc?topic=vpc-it's|ok";
    const md = block([['docs:a', 'T', [DOCS]]], `See ${raw}`, [{ title: 'Odd', url: raw }]);
    expect(md).toContain('<https://cloud.ibm.com/docs/vpc?topic=vpc-it%27s%7Cok>');
    expect(hrefs(render(md))).toEqual([DOCS, 'https://cloud.ibm.com/docs/vpc?topic=vpc-it%27s%7Cok']);
  });
});

