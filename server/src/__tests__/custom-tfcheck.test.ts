import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTerraform, TF_IBM_PROVIDER, TF_VERSION } from '../deploy/custom/tfcheck.js';
import type { TfFiles } from '../deploy/types.js';

const rules = { kind: 'transit-gateway' as const, deploymentId: 'dep1', outsideCrns: ['crn:v1:bluemix:public:is:eu-de:a/x::vpc:v1'] };
const pattern = (): any => JSON.parse(readFileSync(join(__dirname, '../../../corpus/curated/terraform/transit-gateway.tf.json'), 'utf8'));
const main = (tf: any): TfFiles => ({ 'main.tf.json': tf });
const refusedWith = (files: TfFiles, text: string): void => {
  const r = checkTerraform(files, rules);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.reasons.join(' | ')).toContain(text);
};

describe('checkTerraform', () => {
  it('exports the pins', () => {
    expect(TF_IBM_PROVIDER).toBe('1.84.0');
    expect(TF_VERSION).toMatch(/^terraform_v/);
  });

  it('accepts the curated pattern', () => {
    expect(checkTerraform(main(pattern()), rules)).toEqual({ ok: true });
  });

  it('accepts block arrays, depends_on, lifecycle, the literal deployment tag and an ibm provider with region', () => {
    const tf = pattern();
    tf.resource = [tf.resource];
    tf.provider = [{ ibm: [{ region: 'eu-de' }] }];
    tf.resource[0].ibm_tg_gateway.this.tags = ['aa-deployment:dep1'];
    tf.resource[0].ibm_tg_connection.vpc.depends_on = ['ibm_tg_gateway.this'];
    tf.resource[0].ibm_tg_connection.vpc.lifecycle = { create_before_destroy: true };
    expect(checkTerraform(main(tf), rules)).toEqual({ ok: true });
  });

  it('refuses every data source, because a lookup would run with the deployer\'s rights', () => {
    for (const type of ['ibm_is_vpc', 'ibm_resource_group']) {
      const tf = pattern();
      tf.data = { [type]: { a: { name: 'x' } } };
      refusedWith(main(tf), 'not on the list for a Transit Gateway build');
    }
  });

  it('refuses a provisioner in the gateway and a connection block', () => {
    const tf = pattern();
    tf.resource.ibm_tg_gateway.this.provisioner = { 'local-exec': { command: 'id' } };
    refusedWith(main(tf), 'provisioners are not allowed');
    const tf2 = pattern();
    tf2.resource.ibm_tg_gateway.this.connection = { host: 'x' };
    refusedWith(main(tf2), 'provisioners are not allowed');
    const tf3 = pattern();
    tf3.resource.ibm_tg_gateway.this.dynamic = { provisioner: {} };
    refusedWith(main(tf3), 'provisioners are not allowed');
  });

  it('refuses things that are not on the list', () => {
    for (const [kind, type] of [['data', 'http'], ['data', 'external'], ['resource', 'null_resource'], ['resource', 'terraform_data'], ['data', 'ibm_is_subnet'], ['resource', 'ibm_is_instance']]) {
      const tf = pattern();
      tf[kind] = { ...(tf[kind] ?? {}), [type]: { x: {} } };
      refusedWith(main(tf), 'not on the list for a Transit Gateway build');
    }
  });

  it('refuses modules', () => {
    const tf = pattern();
    tf.module = { m: { source: 'x' } };
    refusedWith(main(tf), 'modules are not allowed');
  });

  it('refuses other top-level keys', () => {
    for (const k of ['moved', 'import', 'removed', 'check', 'ephemeral', '//']) {
      const tf = pattern();
      tf[k] = {};
      refusedWith(main(tf), 'top-level');
    }
  });

  it('refuses another provider or another ibm version', () => {
    const tf = pattern();
    tf.terraform.required_providers.http = { source: 'hashicorp/http', version: '3.0.0' };
    refusedWith(main(tf), 'only IBM-Cloud/ibm 1.84.0');
    const tf2 = pattern();
    tf2.terraform.required_providers.ibm.version = '1.85.0';
    refusedWith(main(tf2), 'only IBM-Cloud/ibm 1.84.0');
    const tf3 = pattern();
    tf3.terraform.required_providers.ibm.source = 'evil/ibm';
    refusedWith(main(tf3), 'only IBM-Cloud/ibm 1.84.0');
    const tf4 = pattern();
    tf4.terraform.required_providers.ibm.configuration_aliases = ['ibm.x'];
    refusedWith(main(tf4), 'only IBM-Cloud/ibm 1.84.0');
    const tf5 = pattern();
    delete tf5.terraform;
    refusedWith(main(tf5), 'only IBM-Cloud/ibm 1.84.0');
  });

  it('refuses backend, cloud and other terraform settings', () => {
    for (const k of ['backend', 'cloud', 'experiments', 'provider_meta']) {
      const tf = pattern();
      tf.terraform[k] = {};
      refusedWith(main(tf), `terraform setting "${k}" is not allowed`);
    }
  });

  it('refuses other providers and ibm provider settings beyond region', () => {
    for (const p of [{ http: {} }, { aws: { region: 'x' } }]) {
      const tf = pattern();
      tf.provider = p;
      refusedWith(main(tf), 'only the ibm provider');
    }
    for (const k of ['ibmcloud_api_key', 'iaas_classic_username', 'endpoints_file_path', 'visibility', 'alias']) {
      const tf = pattern();
      tf.provider = { ibm: { region: 'eu-de', [k]: 'x' } };
      refusedWith(main(tf), `ibm provider setting "${k}"`);
    }
  });

  it('refuses a managed ibm_is_vpc', () => {
    const tf = pattern();
    tf.resource.ibm_is_vpc = { v: { name: 'x' } };
    refusedWith(main(tf), 'resource ibm_is_vpc is not on the list for a Transit Gateway build');
  });

  it('refuses a gateway without the deployment tag, with extra-only tags, or in another group', () => {
    const a = pattern();
    a.resource.ibm_tg_gateway.this.tags = ['other'];
    refusedWith(main(a), 'tag');
    const b = pattern();
    delete b.resource.ibm_tg_gateway.this.tags;
    refusedWith(main(b), 'tag');
    const c = pattern();
    c.resource.ibm_tg_gateway.this.tags = ['aa-deployment:someone-else'];
    refusedWith(main(c), 'tag');
    const d = pattern();
    d.resource.ibm_tg_gateway.this.resource_group = 'rg-other';
    refusedWith(main(d), 'resource group');
    const e = pattern();
    delete e.resource.ibm_tg_gateway.this.resource_group;
    refusedWith(main(e), 'resource group');
  });

  it('refuses a connection to a VPC that is not on the outside list', () => {
    const tf = pattern();
    tf.resource.ibm_tg_connection.vpc.network_id = 'crn:v1:bluemix:public:is:eu-de:a/y::vpc:other';
    refusedWith(main(tf), 'not one of the VPCs');
    const ok = pattern();
    ok.resource.ibm_tg_connection.vpc.network_id = rules.outsideCrns[0];
    expect(checkTerraform(main(ok), rules)).toEqual({ ok: true });
  });

  it('refuses bad file names and non-object values', () => {
    refusedWith({ 'main.tf': pattern() }, '.tf.json');
    refusedWith({ 'main.tf.json': 'text' }, 'not a JSON object');
    refusedWith({ 'main.tf.json': [] }, 'not a JSON object');
    refusedWith({ 'main.tf.json': null }, 'not a JSON object');
    refusedWith({}, 'no Terraform files');
  });

  it('refuses file reads, path references and unknown functions in any string', () => {
    for (const expr of ['${file("/etc/passwd")}', '${templatefile("a", {})}', '${filebase64("a")}', '${path.module}', '${path.root}/x', 'x-${FILE("a")}', '${jsondecode(file("a"))}', '${sensitive(var.a)}']) {
      const tf = pattern();
      tf.resource.ibm_tg_gateway.this.name = expr;
      const r = checkTerraform(main(tf), rules);
      expect(r.ok, expr).toBe(false);
    }
    const tf = pattern();
    tf.output = { o: { value: '${file("x")}' } };
    refusedWith(main(tf), 'file');
  });

  it('refuses a shape it does not understand', () => {
    const tf = pattern();
    tf.resource = 'oops';
    refusedWith(main(tf), 'resource');
    const tf2 = pattern();
    tf2.resource.ibm_tg_gateway = [1];
    refusedWith(main(tf2), 'resource');
  });

  it('refuses calls hidden by comments or odd characters inside an expression', () => {
    const bad = [
      '${file /* x */ ("s.txt")}', '${file/**/("s.txt")}', '${file # c\n("s.txt")}', '${file // c\n("s.txt")}', '${var.a ? 1 : 2}',
      '${var.a + 1}', '${[for x in var.a : x]}', '${{a = 1}}', '${var.a => 1}', '${var.a...}', '${var.a\n}', '${var.é}', '${}',
      '%{ if true }x%{ endif }', '$${var.a}', '${"a${var.b}"}', '${var.a', '${upper("x\\n")}', '${var.a - 1}', '${!var.a}',
    ];
    for (const expr of bad) {
      const tf = pattern();
      tf.resource.ibm_tg_gateway.this.name = expr;
      expect(checkTerraform(main(tf), rules).ok, expr).toBe(false);
    }
    const tf = pattern();
    tf.resource.ibm_tg_gateway.this.name = '${file /* x */ ("s.txt")}';
    refusedWith(main(tf), 'file');
  });

  it('accepts plain references, comparisons, literals and approved functions', () => {
    for (const expr of ['${var.name}-${index(var.vpc_crns, each.key)}', '${var.global == true}', '${length(var.vpc_crns) != 0}', '${lookup(var.m, "a", 1)}', '${var.vpc_crns[0]}', '100% sure ($5)']) {
      const tf = pattern();
      tf.resource.ibm_tg_gateway.this.name = expr;
      expect(checkTerraform(main(tf), rules), expr).toEqual({ ok: true });
    }
  });

  it('refuses expressions in keys at any depth', () => {
    const tf = pattern();
    tf.locals = { m: { '${file("x")}': 1 } };
    refusedWith(main(tf), 'key may not contain an expression');
    const tf2 = pattern();
    tf2.resource.ibm_tg_gateway.this.tags_map = { deep: [{ '%{ if true }a%{ endif }': 1 }] };
    refusedWith(main(tf2), 'key may not contain an expression');
  });

  it('refuses a provider setting other than ibm on a resource', () => {
    const tf = pattern();
    tf.resource.ibm_tg_gateway.this.provider = 'http';
    refusedWith(main(tf), 'provider setting of a resource');
    const ok = pattern();
    ok.resource.ibm_tg_gateway.this.provider = 'ibm';
    expect(checkTerraform(main(ok), rules)).toEqual({ ok: true });
  });

  it('pins down connections', () => {
    const a = pattern();
    a.resource.ibm_tg_connection.vpc.network_id = '${var.x}';
    refusedWith(main(a), 'not one of the VPCs');
    const b = pattern();
    b.resource.ibm_tg_connection.vpc.network_type = 'classic';
    refusedWith(main(b), 'network_type');
    const c = pattern();
    delete c.resource.ibm_tg_connection.vpc.network_type;
    refusedWith(main(c), 'network_type');
    const d = pattern();
    d.resource.ibm_tg_connection.vpc.for_each = '${toset(var.other)}';
    refusedWith(main(d), 'not one of the VPCs');
    const e = pattern();
    e.resource.ibm_tg_connection.vpc.gateway = '${ibm_tg_gateway.nope.id}';
    refusedWith(main(e), 'declared in these files');
    const f = pattern();
    f.resource.ibm_tg_connection.vpc.gateway = 'gw-123';
    refusedWith(main(f), 'declared in these files');
  });

  it('allows exactly one gateway, with no count or for_each', () => {
    const two = pattern();
    two.resource.ibm_tg_gateway.other = JSON.parse(JSON.stringify(two.resource.ibm_tg_gateway.this));
    refusedWith(main(two), 'exactly one ibm_tg_gateway');
    const split = pattern();
    const second = pattern();
    delete second.resource.ibm_tg_connection;
    delete second.terraform;
    delete second.variable;
    refusedWith({ ...main(split), 'more.tf.json': second }, 'exactly one ibm_tg_gateway');
    const counted = pattern();
    counted.resource.ibm_tg_gateway.this.count = 2;
    refusedWith(main(counted), 'may not use count or for_each');
    const each = pattern();
    each.resource.ibm_tg_gateway.this.for_each = '${toset(var.vpc_crns)}';
    refusedWith(main(each), 'may not use count or for_each');
    const none = pattern();
    delete none.resource.ibm_tg_gateway;
    refusedWith(main(none), 'exactly one ibm_tg_gateway');
  });

  it('allows exactly one connection resource, the for_each one over the chosen VPCs', () => {
    const two = pattern();
    const extra = JSON.parse(JSON.stringify(two.resource.ibm_tg_connection.vpc));
    delete extra.for_each;
    extra.network_id = rules.outsideCrns[0];
    two.resource.ibm_tg_connection.extra = extra;
    refusedWith(main(two), 'exactly one ibm_tg_connection');
    const twoEach = pattern();
    twoEach.resource.ibm_tg_connection.again = JSON.parse(JSON.stringify(twoEach.resource.ibm_tg_connection.vpc));
    refusedWith(main(twoEach), 'exactly one ibm_tg_connection');
    const counted = pattern();
    counted.resource.ibm_tg_connection.vpc.count = 3;
    refusedWith(main(counted), 'for_each over toset(var.vpc_crns)');
    const single = pattern();
    delete single.resource.ibm_tg_connection.vpc.for_each;
    single.resource.ibm_tg_connection.vpc.network_id = rules.outsideCrns[0];
    refusedWith(main(single), 'for_each over toset(var.vpc_crns)');
    const none = pattern();
    delete none.resource.ibm_tg_connection;
    refusedWith(main(none), 'exactly one ibm_tg_connection');
  });

  it('refuses unsafe file names', () => {
    for (const n of ['x_override.tf.json', 'override.tf.json', '.tf.json', '.hidden.tf.json', 'a/b.tf.json', 'a\\b.tf.json', '..tf.json', 'a..b.tf.json']) {
      refusedWith({ [n]: pattern() }, 'file name');
    }
  });

  it('keeps variables the app sets, and variable bodies, under control', () => {
    for (const v of ['resource_group_id', 'deployment_tag', 'vpc_crns', 'global']) {
      const tf = pattern();
      tf.variable[v].default = 'x';
      refusedWith(main(tf), 'may not have a default');
    }
    const a = pattern();
    a.variable.extra = { type: 'string', default: '${file("x")}' };
    expect(checkTerraform(main(a), rules).ok).toBe(false);
    const b = pattern();
    b.variable.extra = { type: 'string', sensitive: true };
    refusedWith(main(b), 'variable setting "sensitive"');
    const c = pattern();
    c.variable.extra = { type: 'string', validation: { condition: '${true}' } };
    refusedWith(main(c), 'variable setting "validation"');
    const d = pattern();
    d.variable.extra = { type: 'string', default: 'plain' };
    expect(checkTerraform(main(d), rules)).toEqual({ ok: true });
  });
  describe('the job credential (iam_token)', () => {
    const withToken = (): any => {
      const tf = pattern();
      tf.provider = { ibm: { region: 'eu-de', iam_token: '${var.iam_token}' } };
      tf.variable.iam_token = { type: 'string', sensitive: true };
      return tf;
    };

    it('the curated pattern carries the provider block and the sensitive variable', () => {
      const tf = pattern();
      expect(tf.provider.ibm.iam_token).toBe('${var.iam_token}');
      expect(tf.variable.iam_token).toEqual({ type: 'string', sensitive: true });
    });

    it('accepts iam_token set to exactly var.iam_token when the variable is sensitive, also in arrays and another file', () => {
      expect(checkTerraform(main(withToken()), rules)).toEqual({ ok: true });
      const arr = withToken();
      arr.provider = [{ ibm: [{ region: 'eu-de', iam_token: '${var.iam_token}' }] }];
      expect(checkTerraform(main(arr), rules)).toEqual({ ok: true });
      const tf = withToken();
      const decl = tf.variable.iam_token;
      delete tf.variable.iam_token;
      expect(checkTerraform({ 'main.tf.json': tf, 'vars.tf.json': { variable: { iam_token: decl } } }, rules)).toEqual({ ok: true });
    });

    it('refuses iam_token when the variable is missing, not sensitive, or sensitive but not true', () => {
      const a = withToken();
      delete a.variable.iam_token;
      refusedWith(main(a), 'iam_token');
      const b = withToken();
      b.variable.iam_token = { type: 'string' };
      refusedWith(main(b), 'iam_token');
      const c = withToken();
      c.variable.iam_token.sensitive = 'true';
      refusedWith(main(c), 'sensitive');
      const d = withToken();
      d.variable.iam_token.sensitive = false;
      refusedWith(main(d), 'iam_token');
    });

    it('refuses a literal value, another variable, another expression, or a template around it', () => {
      for (const v of ['abc', '${var.name}', '${var.iam_token} ', 'x${var.iam_token}', '${lower(var.iam_token)}', '${file("t")}', '${var.iam_token}${var.name}', 5, null, ['${var.iam_token}']]) {
        const tf = withToken();
        tf.provider.ibm.iam_token = v;
        refusedWith(main(tf), 'iam_token');
      }
    });

    it('refuses every other credential key', () => {
      for (const k of ['ibmcloud_api_key', 'iam_refresh_token', 'iaas_classic_api_key', 'iam_profile_id', 'function_namespace']) {
        const tf = withToken();
        tf.provider.ibm[k] = '${var.iam_token}';
        refusedWith(main(tf), `ibm provider setting "${k}"`);
      }
    });

    it('keeps the variable honest: no default, string type, no other sensitive variable', () => {
      const a = withToken();
      a.variable.iam_token.default = 'x';
      refusedWith(main(a), 'may not have a default');
      const b = withToken();
      b.variable.iam_token.type = 'list(string)';
      refusedWith(main(b), 'iam_token');
      const c = withToken();
      c.variable.name.sensitive = true;
      refusedWith(c && main(c), 'variable setting "sensitive"');
    });
  });
  describe('the token may be used only by the provider block', () => {
    const withToken = (): any => pattern();
    const T = '${var.iam_token}';
    const refusedAt = (mutate: (tf: any) => void, text = 'iam_token'): void => {
      const tf = withToken();
      mutate(tf);
      refusedWith(main(tf), text);
    };

    it('the pattern starting point still passes', () => {
      expect(checkTerraform(main(withToken()), rules)).toEqual({ ok: true });
    });

    it('refuses the token in the gateway name', () => refusedAt((tf) => { tf.resource.ibm_tg_gateway.this.name = `${T}-gw`; }));
    it('refuses the token in a tag', () => refusedAt((tf) => { tf.resource.ibm_tg_gateway.this.tags = ['${var.deployment_tag}', T]; }));
    it('refuses the token in an output', () => refusedAt((tf) => { tf.output = { o: { value: T } }; }));
    it('refuses the token in a sensitive output too', () => refusedAt((tf) => { tf.output = { o: { value: T, sensitive: true } }; }));
    it('refuses the token through a local', () => refusedAt((tf) => { tf.locals = { t: T }; tf.output = { o: { value: '${local.t}' } }; }));
    it('refuses the token inside a function wrapper', () => {
      for (const e of ['${upper(var.iam_token)}', '${format("%s", var.iam_token)}', '${join(",", [var.iam_token, "x"])}', '${lower(upper(var.iam_token))}']) {
        refusedAt((tf) => { tf.resource.ibm_tg_gateway.this.name = e; });
      }
    });
    it('refuses the token in for_each, and in a connection attribute', () => {
      refusedAt((tf) => { tf.resource.ibm_tg_connection.vpc.for_each = '${toset([var.iam_token])}'; });
      refusedAt((tf) => { tf.resource.ibm_tg_connection.vpc.name = '${var.name}-${var.iam_token}'; });
    });
    it('refuses other spellings: index syntax, spaces, a quoted name', () => {
      for (const e of ['${var["iam_token"]}', '${ var.iam_token }', '${var . iam_token}', '${var["iam_" ]}', '${var[each.key]}', '${var}', '${keys(var)}', '${merge(var)}']) {
        refusedAt((tf) => { tf.resource.ibm_tg_gateway.this.name = e; }, 'var');
      }
    });
    it('refuses the provider value with anything extra, or the token in another provider setting', () => {
      for (const v of ['${var.iam_token}x', 'x${var.iam_token}', '${var.iam_token}${var.iam_token}', '${upper(var.iam_token)}']) {
        refusedAt((tf) => { tf.provider.ibm.iam_token = v; });
      }
      refusedAt((tf) => { tf.provider.ibm.region = T; });
    });
    it('refuses a second provider block that uses the token with another key', () => refusedAt((tf) => { tf.provider = [tf.provider, { ibm: { region: T } }]; }));
    it('refuses sensitive on an output, and any output key beyond value and description', () => {
      refusedAt((tf) => { tf.output = { o: { value: 'x', sensitive: true } }; }, 'output setting "sensitive"');
      refusedAt((tf) => { tf.output = { o: { value: 'x', depends_on: [] } }; }, 'output setting "depends_on"');
    });
    it('still accepts a plain output and the token used once by the provider', () => {
      const tf = withToken();
      tf.output = { gateway_id: { value: '${ibm_tg_gateway.this.id}', description: 'the id' } };
      expect(checkTerraform(main(tf), rules)).toEqual({ ok: true });
    });
  });
});
