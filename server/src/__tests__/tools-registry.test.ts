import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { corpusTools } from '../tools/corpus.js';
import { readTools, toAnthropicTools } from '../tools/registry.js';
import type { ReadTool } from '../tools/types.js';

const NON_STRICT = ['search_corpus', 'read_corpus_entry', 'search_ibm_docs'];
const allTools = () => [...readTools({ runTidy: vi.fn() as never, runAudit: vi.fn() }), ...corpusTools({} as never)];

describe('toAnthropicTools', () => {
  it('emits no length, range, pattern or format keyword and no $schema, at any depth', () => {
    const banned = [
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'pattern',
      'format',
      '$schema',
    ];
    const NAME_MAPS = new Set(['properties', '$defs', 'definitions']);
    const walk = (n: unknown, path: string) => {
      if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${path}[${i}]`));
      if (n && typeof n === 'object') {
        const o = n as Record<string, unknown>;
        for (const k of banned) expect(o, `${path}.${k}`).not.toHaveProperty(k);
        if (o.type === 'object') expect(o.additionalProperties, path).toBe(false);
        for (const [k, v] of Object.entries(o)) {
          if (NAME_MAPS.has(k) && v && typeof v === 'object') {
            // keys here are names, not keywords: walk each child schema only
            for (const [name, child] of Object.entries(v)) walk(child, `${path}.${k}.${name}`);
          } else walk(v, `${path}.${k}`);
        }
      }
    };
    for (const t of toAnthropicTools(allTools())) {
      walk(t.input_schema, t.name);
      expect(t.strict).toBe(!NON_STRICT.includes(t.name));
      expect(t.eager_input_streaming).toBe(true);
    }
  });

  it('keeps properties named like keywords, and still strips keywords inside them', () => {
    const fake: ReadTool = {
      name: 'x',
      description: 'x',
      input: z.object({ format: z.string().min(1), pattern: z.string(), minimum: z.number() }),
      run: async () => ({ data: null, unchecked: [], calls: [] }),
    };
    const schema = toAnthropicTools([fake])[0].input_schema as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    expect(Object.keys(schema.properties).sort()).toEqual(['format', 'minimum', 'pattern']);
    expect([...schema.required].sort()).toEqual(['format', 'minimum', 'pattern']);
    expect(schema.properties.format).not.toHaveProperty('minLength');
    expect(schema.properties.format.type).toBe('string');
  });

  it('strips banned keywords a future tool might add', () => {
    const fake: ReadTool = {
      name: 'x',
      description: 'x',
      input: z.object({
        a: z.string().min(1).max(5).regex(/a/),
        n: z.number().min(1).max(3),
        e: z.email(),
      }),
      run: async () => ({ data: null, unchecked: [], calls: [] }),
    };
    const s = JSON.stringify(toAnthropicTools([fake])[0].input_schema);
    for (const k of [
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'pattern',
      'format',
      '$schema',
    ]) {
      expect(s).not.toContain(`"${k}"`);
    }
  });

  it('sets strict and eager_input_streaming on every tool', () => {
    const tools = toAnthropicTools(allTools());
    expect(tools.length).toBeGreaterThanOrEqual(5);
    for (const t of tools) {
      expect(t.strict).toBe(!NON_STRICT.includes(t.name));
      expect(t.eager_input_streaming).toBe(true);
      expect(t.input_schema.type).toBe('object');
      expect((t.input_schema as Record<string, unknown>).additionalProperties).toBe(false);
    }
  });
});
