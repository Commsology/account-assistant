import { describe, expect, it } from 'vitest';
import { classify } from '../command/classify.js';
import { judge, readBackFor } from '../command/readBack.js';

const ctx = { workDir: "/h/.aa/work/c1", home: "/h", named: [] as string[] };
const CRN = 'crn:v1:bluemix:public:is:eu-de:a/acc123::vpc:r010-1111';

// One sample approved line per supported kind, and the read line the app derives from it.
const SAMPLES: [string, string][] = [
  [`ibmcloud resource tag-attach --tag-names aa:x,env:y --resource-id ${CRN}`, `ibmcloud resource search 'crn:"${CRN}"' --output json`],
  [`ibmcloud resource tag-detach --tag-names aa:x --resource-id=${CRN}`, `ibmcloud resource search 'crn:"${CRN}"' --output json`],
  ['ibmcloud is instance-stop 0717-abc --force', 'ibmcloud is instance 0717-abc --output json'],
  ['ibmcloud is instance-start 0717-abc', 'ibmcloud is instance 0717-abc --output json'],
  ['ibmcloud is instance-reboot 0717-abc', 'ibmcloud is instance 0717-abc --output json'],
  ['ibmcloud is vpc-create my-vpc --resource-group-name lab', 'ibmcloud is vpcs --output json'],
  ['ibmcloud is subnet-create my-sub r010-1111 --zone eu-de-1', 'ibmcloud is subnets --output json'],
  ['ibmcloud is volume-create my-vol general-purpose eu-de-1', 'ibmcloud is volumes --output json'],
  ['ibmcloud is floating-ip-reserve my-fip --zone eu-de-1', 'ibmcloud is floating-ips --output json'],
  ['ibmcloud is vpc-delete r010-1111 -f', 'ibmcloud is vpc r010-1111 --output json'],
  ['ibmcloud is subnet-delete 0717-s1', 'ibmcloud is subnet 0717-s1 --output json'],
  ['ibmcloud is volume-delete r010-v1 --force', 'ibmcloud is volume r010-v1 --output json'],
  ['ibmcloud is floating-ip-release r010-f1', 'ibmcloud is floating-ip r010-f1 --output json'],
  ['ibmcloud oc worker-pool resize --cluster c1 --worker-pool default --size-per-zone 3', 'ibmcloud oc worker-pool get --cluster c1 --worker-pool default --output json'],
  ['oc delete pod web-1 -n apps', 'oc get pod web-1 -n apps -o name'],
  ['kubectl delete deployment/web -n apps', 'kubectl get deployment/web -n apps -o name'],
  ['oc scale deployment/web --replicas=3 -n apps', 'oc get deployment/web -n apps -o json'],
];

describe('the read-back table', () => {
  it.each(SAMPLES)('derives a read from %s', (line, read) => {
    expect(readBackFor(line)?.read).toBe(read);
  });

  it.each(SAMPLES)('derives a line the classifier treats as a read: %s', (line) => {
    const rb = readBackFor(line);
    expect(classify(rb!.read, ctx).verdict.kind).toBe('read');
  });

  it.each([
    'ibmcloud is vpc-update r010-1 --name x',
    'oc delete -f app.yaml',
    'oc apply -f app.yaml',
    'oc delete pod --all -n apps',
    'oc delete pod a b',
    'oc get pods',
    'ibmcloud is instance-stop 0717-abc | cat',
    'ibmcloud is vpc-create',
    'terraform apply',
    'ibmcloud is instance-stop $ID',
  ])('has no read-back for %s', (line) => {
    expect(readBackFor(line)).toBeNull();
  });

  it('judges a stop: stopping and stopped match, running does not', () => {
    const rb = readBackFor('ibmcloud is instance-stop 0717-abc')!;
    expect(judge(rb, { exitCode: 0, text: '{"status": "stopped"}' })).toBe('shown');
    expect(judge(rb, { exitCode: 0, text: '{"status": "stopping"}' })).toBe('shown');
    expect(judge(rb, { exitCode: 0, text: '{"status": "running"}' })).toBe('unchanged');
    expect(judge(rb, { exitCode: 1, text: 'Resource not found' })).toBe('unchanged');
  });

  it('judges a delete: not found matches, a listed resource does not', () => {
    const rb = readBackFor('ibmcloud is vpc-delete r010-1')!;
    expect(judge(rb, { exitCode: 1, text: 'FAILED\nA vpc with the specified identifier could not be found.' })).toBe('not_found');
    expect(judge(rb, { exitCode: 0, text: '{"status": "deleting"}' })).toBe('unchanged');
    const oc = readBackFor('oc delete pod web-1')!;
    expect(judge(oc, { exitCode: 1, text: 'Error from server (NotFound): pods "web-1" not found' })).toBe('not_found');
    expect(judge(oc, { exitCode: 0, text: 'pod/web-1' })).toBe('unchanged');
  });

  it('judges a tag: attach needs every tag listed, detach needs it gone', () => {
    const attach = readBackFor('ibmcloud resource tag-attach --tag-names a:1,b:2 --resource-id crn:x:y')!;
    expect(judge(attach, { exitCode: 0, text: '{"items":[{"tags":["a:1","b:2"]}]}' })).toBe('shown');
    expect(judge(attach, { exitCode: 0, text: '{"items":[{"tags":["a:1"]}]}' })).toBe('unchanged');
    const detach = readBackFor('ibmcloud resource tag-detach --tag-names a:1 --resource-id crn:x:y')!;
    expect(judge(detach, { exitCode: 0, text: '{"items":[{"tags":["b:2"]}]}' })).toBe('shown');
    expect(judge(detach, { exitCode: 0, text: '{"items":[{"tags":["a:1"]}]}' })).toBe('unchanged');
  });

  it('judges a create by its name in the list, a resize and a scale by the number', () => {
    const create = readBackFor('ibmcloud is vpc-create my-vpc')!;
    expect(judge(create, { exitCode: 0, text: '[{"name": "my-vpc"}]' })).toBe('shown');
    expect(judge(create, { exitCode: 0, text: '[{"name": "other"}]' })).toBe('unchanged');
    const resize = readBackFor('ibmcloud oc worker-pool resize --cluster c1 --worker-pool p --size-per-zone 3')!;
    expect(judge(resize, { exitCode: 0, text: '{"workerCount": 3}' })).toBe('shown');
    expect(judge(resize, { exitCode: 0, text: '{"workerCount": 2}' })).toBe('unchanged');
    const scale = readBackFor('oc scale deployment/web --replicas=3')!;
    expect(judge(scale, { exitCode: 0, text: '{"spec": {"replicas": 3}}' })).toBe('shown');
    expect(judge(scale, { exitCode: 0, text: '{"spec": {"replicas": 1}}' })).toBe('unchanged');
  });
});
