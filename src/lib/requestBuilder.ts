import type { FieldDescriptor } from "../types";

export type BodyDraft = {
  label: string;
  body: Record<string, unknown>;
};

export function createQueryParams(defs: FieldDescriptor[]): { in: "query"; name: string; value: unknown }[] {
  const params: { in: "query"; name: string; value: unknown }[] = [];

  for (const def of defs) {
    if (def.required) {
      params.push({ in: "query", name: def.name, value: deduceValue(def) });
    }
  }

  const hasOptionalMax = defs.some((d) => !d.required && d.name === "maxResults");
  if (hasOptionalMax && !params.some((p) => p.name === "maxResults")) {
    params.push({ in: "query", name: "maxResults", value: 5 });
  }

  return params;
}

export function draftBodies(fields: FieldDescriptor[] | null | undefined): BodyDraft[] {
  if (!fields || fields.length === 0) return [];
  const required = fields.filter((f) => f.required);
  const optional = fields.filter((f) => !f.required);

  const attempts: BodyDraft[] = [];

  if (required.length > 0) {
    attempts.push({ label: "required-fields", body: shapeObject(required, false) });
  }

  if (required.some((f) => f.type === "object")) {
    attempts.push({ label: "required-simplified", body: shapeObject(required, true) });
  }

  if (optional.length > 0) {
    attempts.push({ label: "with-optional", body: { ...shapeObject(required, false), ...shapeObject(optional, false) } });
  }

  attempts.push({ label: "empty-object", body: {} });

  return attempts;
}

function shapeObject(fields: FieldDescriptor[], simpleObjects: boolean): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const field of fields) {
    obj[field.name] = deduceValue(field, simpleObjects);
  }
  return obj;
}

function deduceValue(field: FieldDescriptor, preferFlat: boolean = false): unknown {
  const name = field.name.toLowerCase();
  const desc = field.description.toLowerCase();

  switch (field.type) {
    case "boolean":
      return true;
    case "integer":
    case "number":
      if (desc.includes("limit") || desc.includes("max")) return 5;
      if (desc.includes("page") || desc.includes("offset")) return 1;
      return 1;
    case "array":
      return [];
    case "object":
      return preferFlat ? { value: "sample" } : fabricateObject(field);
    case "string":
    default:
      return fabricateString(name, desc);
  }
}

function fabricateString(name: string, desc: string): string {
  if (desc.includes("base64") && (desc.includes("rfc 2822") || desc.includes("rfc2822") || desc.includes("email message"))) {
    return encodeEmailPayload();
  }
  if (desc.includes("rfc3339") || desc.includes("iso 8601") || desc.includes("timestamp") || name.includes("time")) {
    return new Date(Date.now() + 3600_000).toISOString();
  }
  if (name.includes("email") || desc.includes("email address")) {
    return "pavelalam401@gmail.com";
  }
  if (desc.includes("url") || desc.includes("uri")) {
    return "https://example.com/callback";
  }
  if (desc.includes("timezone")) {
    return "UTC";
  }
  return `sample-${name || "value"}`;
}

function fabricateObject(field: FieldDescriptor): Record<string, unknown> {
  const desc = field.description.toLowerCase();
  const obj: Record<string, unknown> = {};
  const matches = [...field.description.matchAll(/'(\w+)'/g)];

  if (matches.length > 0) {
    for (const match of matches) {
      const key = match[1];
      if (key.toLowerCase() === "datetime" || key === "dateTime") {
        const offsetHours = field.name.toLowerCase().includes("end") ? 2 : 1;
        obj[key] = new Date(Date.now() + offsetHours * 3600_000).toISOString();
      } else if (key.toLowerCase() === "timezone") {
        obj[key] = "UTC";
      } else if (key.toLowerCase() === "raw") {
        obj[key] = encodeEmailPayload();
      } else {
        obj[key] = `sample-${key}`;
      }
    }
    return obj;
  }

  if (desc.includes("time") || desc.includes("date")) {
    obj.dateTime = new Date(Date.now() + 3600_000).toISOString();
    obj.timeZone = "UTC";
    return obj;
  }

  if (desc.includes("message")) {
    obj.raw = encodeEmailPayload();
    return obj;
  }

  return { value: "sample" };
}

function encodeEmailPayload(): string {
  const generatedAt = new Date().toISOString();
  const headers = [
    "From: pavelalam2002@gmail.com",
    "To: pavelalam401@gmail.com",
    "Subject: Endpoint validation",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Synthetic email generated for endpoint validation at ${generatedAt}.`
  ].join("\r\n");

  if (typeof Buffer !== "undefined") {
    return Buffer.from(headers).toString("base64url");
  }
  return btoa(headers).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
