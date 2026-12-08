export const VPC_REGIONS: readonly string[] = [
  'us-south',
  'us-east',
  'eu-de',
  'eu-gb',
  'eu-es',
  'jp-tok',
  'jp-osa',
  'au-syd',
  'ca-tor',
  'ca-mon',
  'br-sao',
];

/** The query every VPC call carries. The change allow-list accepts exactly this, or none. */
export const VPC_QUERY = 'version=2026-08-07&generation=2';

/** Build a VPC API URL. `path` may already carry a query string. */
export function vpcUrl(region: string, path: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `https://${region}.iaas.cloud.ibm.com/v1/${path}${sep}${VPC_QUERY}`;
}
