/**
 * Canonical description for an endpoint entry from endpoints.json.
 * Exported twice so legacy names still work for the harness.
 */
export type EndpointProfile = {
  tool_slug: string;
  description: string;
  method: string;
  path: string;
  required_scopes: string[];
  parameters: {
    query: FieldDescriptor[];
    path: FieldDescriptor[];
    body: {
      content_type: string;
      fields: FieldDescriptor[];
    } | null;
  };
};

export type EndpointDefinition = EndpointProfile;

export type FieldDescriptor = {
  name: string;
  type: string;
  required: boolean;
  description: string;
};

export type ParameterDef = FieldDescriptor;

/**
 * Outcome labels for a single endpoint invocation.
 * Kept narrow so downstream aggregation logic is predictable.
 */
export type EndpointVerdict =
  | "valid"
  | "invalid_endpoint"
  | "insufficient_scopes"
  | "error";

export type EndpointStatus = EndpointVerdict;

/** A single row inside the authored agent report payload. */
export type EndpointResultEntry = {
  tool_slug: string;
  method: string;
  path: string;
  status: EndpointVerdict;
  http_status_code: number | null;
  /** Detailed rationale describing how the endpoint was classified. */
  response_summary: string;
  /** Sanitized response payload. */
  response_body: unknown;
  required_scopes: string[];
  /** Scopes available on the connected account. */
  available_scopes: string[];
};

export type EndpointReport = EndpointResultEntry;

/** Composite report returned to the runner script. */
export type ValidationDigest = {
  timestamp: string;
  total_endpoints: number;
  results: EndpointResultEntry[];
  summary: {
    valid: number;
    invalid_endpoint: number;
    insufficient_scopes: number;
    error: number;
  };
};

export type TestReport = ValidationDigest;
