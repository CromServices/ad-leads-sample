import { createHmac } from "node:crypto";

/** One lead as the Graph API returns it. */
export type GraphLead = {
  id: string;
  created_time: string;
  ad_id?: string;
  ad_name?: string;
  campaign_name?: string;
  form_id?: string;
  is_organic?: boolean;
  platform?: string;
  field_data: { name: string; values: string[] }[];
};

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** True when a later try may work (network, 5xx, rate limit). */
    readonly retryable: boolean,
    readonly code: number = 0,
  ) {
    super(message);
  }
}

const LEAD_FIELDS = "field_data,created_time,ad_id,ad_name,campaign_name,form_id,is_organic,platform";
/** The fields the job asks for. Used when the token lacks ads_management for ad names. */
const LEAD_FIELDS_MIN = "field_data,created_time,ad_id,form_id";

/** appsecret_proof: HMAC-SHA256 of the access token keyed with the app secret. */
export function appSecretProof(appSecret: string, accessToken: string): string {
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

export type GraphClient = {
  fetchLead(leadgenId: string): Promise<GraphLead>;
  formName(formId: string): Promise<string>;
};

export function createGraphClient(opts: {
  version: string;
  accessToken: string;
  appSecret: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}): GraphClient {
  const doFetch = opts.fetch ?? fetch;
  const proof = appSecretProof(opts.appSecret, opts.accessToken);
  const formNames = new Map<string, string>();

  async function get(id: string, fields: string): Promise<Record<string, unknown>> {
    if (!/^\d{1,40}$/.test(id)) throw new GraphError("id is not numeric", null, false);
    const url = new URL(`https://graph.facebook.com/${opts.version}/${id}`);
    url.searchParams.set("fields", fields);
    url.searchParams.set("appsecret_proof", proof);
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        headers: { authorization: `Bearer ${opts.accessToken}` },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
    } catch {
      throw new GraphError("graph request failed", null, true);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const err = (body.error ?? {}) as Record<string, unknown>;
      const code = typeof err.code === "number" ? err.code : 0;
      const retryable = res.status >= 500 || res.status === 429 || [1, 2, 4, 17, 32, 613].includes(code);
      throw new GraphError(`graph ${res.status} code ${code}`, res.status, retryable, code);
    }
    return body;
  }

  return {
    async fetchLead(leadgenId) {
      let body: Record<string, unknown>;
      try {
        body = await get(leadgenId, LEAD_FIELDS);
      } catch (err) {
        // 100 bad field / 200 or 10 permission: ask again for the core fields only.
        if (err instanceof GraphError && [10, 100, 200].includes(err.code)) {
          body = await get(leadgenId, LEAD_FIELDS_MIN);
        } else {
          throw err;
        }
      }
      if (typeof body.id !== "string" || !Array.isArray(body.field_data)) {
        throw new GraphError("graph lead has no field_data", 200, false);
      }
      return body as unknown as GraphLead;
    },
    async formName(formId) {
      if (!formId) return "";
      const cached = formNames.get(formId);
      if (cached !== undefined) return cached;
      try {
        const body = await get(formId, "name");
        const name = typeof body.name === "string" ? body.name : "";
        formNames.set(formId, name);
        return name;
      } catch {
        return "";
      }
    },
  };
}
