#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
const OBOT_URL = process.env.OBOT_URL?.replace(/\/$/, "");
const OBOT_TOKEN = process.env.OBOT_TOKEN;
if (!OBOT_URL) {
    console.error("[obot-admin-mcp] OBOT_URL is required (e.g. https://obot.example.com)");
    process.exit(1);
}
if (!OBOT_TOKEN) {
    console.error("[obot-admin-mcp] OBOT_TOKEN is required");
    process.exit(1);
}
async function obotFetch(path, init = {}) {
    const res = await fetch(`${OBOT_URL}${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${OBOT_TOKEN}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            ...init.headers,
        },
    });
    const text = await res.text();
    let body = text;
    try {
        body = text ? JSON.parse(text) : null;
    }
    catch {
        // keep raw text
    }
    if (!res.ok) {
        const detail = typeof body === "string" ? body : JSON.stringify(body);
        throw new Error(`obot ${res.status} ${res.statusText} on ${path}: ${detail}`);
    }
    return body;
}
function buildEnvList(env, sensitive) {
    const sens = new Set(sensitive ?? []);
    return Object.entries(env ?? {}).map(([key, value]) => ({
        key,
        value: String(value),
        required: true,
        sensitive: sens.has(key),
    }));
}
const tools = [
    {
        name: "list_mcp_servers",
        description: "List MCP servers currently registered in obot. Returns id, name, runtime, configured-state, and the connectURL you'd hand to claude.ai.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "get_mcp_server",
        description: "Get full details of one MCP server by id (including manifest, env, missingRequiredEnvVars).",
        inputSchema: {
            type: "object",
            properties: { id: { type: "string", description: "MCP server id, e.g. ms1mwrmr" } },
            required: ["id"],
            additionalProperties: false,
        },
    },
    {
        name: "add_npx_mcp",
        description: "Install a new MCP server in obot that runs as `npx <package>` (stdio). Use this for npm-published MCP servers.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Display name shown in obot UI." },
                package: { type: "string", description: "npm package name, e.g. n8n-mcp or @scope/foo." },
                shortDescription: { type: "string" },
                env: {
                    type: "object",
                    description: "Env vars passed to the MCP process. Keys go in manifest.env[]. Mark secrets via sensitiveKeys.",
                    additionalProperties: { type: "string" },
                },
                sensitiveKeys: {
                    type: "array",
                    items: { type: "string" },
                    description: "Keys in `env` that should be marked sensitive (API keys, tokens).",
                },
                alias: {
                    type: "string",
                    description: "Optional short alias used in URLs/logs.",
                },
            },
            required: ["name", "package"],
            additionalProperties: false,
        },
    },
    {
        name: "add_remote_mcp",
        description: "Register a remote MCP server URL so obot proxies it. Use for HTTP/SSE MCPs hosted elsewhere.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string" },
                url: { type: "string", description: "Remote MCP endpoint URL." },
                shortDescription: { type: "string" },
                alias: { type: "string" },
            },
            required: ["name", "url"],
            additionalProperties: false,
        },
    },
    {
        name: "delete_mcp_server",
        description: "Delete an MCP server from obot by id. Irreversible.",
        inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
            additionalProperties: false,
        },
    },
    {
        name: "configure_mcp_server",
        description: "Set the runtime env values on an existing MCP server (i.e. fill in missingRequiredEnvVars). Sends env as a flat key→value map to obot's configure endpoint.",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string" },
                env: {
                    type: "object",
                    description: "Flat map of env-var key to value, e.g. {\"N8N_API_KEY\": \"...\"}.",
                    additionalProperties: { type: "string" },
                },
            },
            required: ["id", "env"],
            additionalProperties: false,
        },
    },
    {
        name: "list_catalog_entries",
        description: "List MCP catalog entries available in obot's default catalog. Optional substring filter on name/id.",
        inputSchema: {
            type: "object",
            properties: { search: { type: "string" } },
            additionalProperties: false,
        },
    },
];
const server = new Server({ name: "obot-admin-mcp", version: "0.3.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {});
    try {
        switch (name) {
            case "list_mcp_servers": {
                const data = await obotFetch("/api/mcp-servers");
                const summary = (data.items ?? []).map((i) => ({
                    id: i.id,
                    name: i.manifest?.name,
                    runtime: i.manifest?.runtime,
                    configured: i.configured,
                    missingRequiredEnvVars: i.missingRequiredEnvVars ?? [],
                    connectURL: i.connectURL,
                }));
                return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
            }
            case "get_mcp_server": {
                const data = await obotFetch(`/api/mcp-servers/${encodeURIComponent(args.id)}`);
                return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
            }
            case "add_npx_mcp": {
                const body = {
                    manifest: {
                        name: args.name,
                        shortDescription: args.shortDescription ?? "",
                        runtime: "npx",
                        npxConfig: { package: args.package },
                        env: buildEnvList(args.env, args.sensitiveKeys),
                    },
                };
                if (args.alias)
                    body.alias = args.alias;
                const created = await obotFetch("/api/mcp-servers", {
                    method: "POST",
                    body: JSON.stringify(body),
                });
                let configured = created;
                if (args.env && Object.keys(args.env).length > 0) {
                    configured = await obotFetch(`/api/mcp-servers/${encodeURIComponent(created.id)}/configure`, { method: "POST", body: JSON.stringify(args.env) });
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                id: configured.id,
                                connectURL: configured.connectURL,
                                configured: configured.configured,
                                missingRequiredEnvVars: configured.missingRequiredEnvVars ?? [],
                                hint: "Add the connectURL to claude.ai as a custom connector. If missingRequiredEnvVars is non-empty, call configure_mcp_server with the missing keys.",
                            }, null, 2),
                        },
                    ],
                };
            }
            case "add_remote_mcp": {
                const body = {
                    manifest: {
                        name: args.name,
                        shortDescription: args.shortDescription ?? "",
                        runtime: "remote",
                        remoteConfig: { url: args.url },
                    },
                };
                if (args.alias)
                    body.alias = args.alias;
                const data = await obotFetch("/api/mcp-servers", {
                    method: "POST",
                    body: JSON.stringify(body),
                });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({ id: data.id, connectURL: data.connectURL }, null, 2),
                        },
                    ],
                };
            }
            case "configure_mcp_server": {
                const data = await obotFetch(`/api/mcp-servers/${encodeURIComponent(args.id)}/configure`, { method: "POST", body: JSON.stringify(args.env ?? {}) });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                id: data.id,
                                configured: data.configured,
                                missingRequiredEnvVars: data.missingRequiredEnvVars ?? [],
                                connectURL: data.connectURL,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "delete_mcp_server": {
                await obotFetch(`/api/mcp-servers/${encodeURIComponent(args.id)}`, { method: "DELETE" });
                return { content: [{ type: "text", text: `deleted ${args.id}` }] };
            }
            case "list_catalog_entries": {
                const data = await obotFetch("/api/mcp-catalogs/default/entries");
                let items = data.items ?? [];
                if (typeof args.search === "string" && args.search.length > 0) {
                    const q = args.search.toLowerCase();
                    items = items.filter((e) => ((e.id ?? "") + " " + (e.manifest?.name ?? "")).toLowerCase().includes(q));
                }
                const summary = items.map((e) => ({ id: e.id, name: e.manifest?.name }));
                return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }
    catch (err) {
        return {
            isError: true,
            content: [{ type: "text", text: err?.message ?? String(err) }],
        };
    }
});
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[obot-admin-mcp] connected, target=${OBOT_URL}`);
