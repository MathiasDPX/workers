const OWNER = "MathiasDPX";
const REPO = "bornes";
const API = "https://api.github.com";
const APK_CONTENT_TYPE = "application/vnd.android.package-archive";

const BASE = "/bornes";
const CACHE_TTL = 60;
const KINDS = {
    debug: "debug.apk",
    release: "release.apk",
};

class HttpError extends Error {
    constructor(status, message, hint) {
        super(message);
        this.status = status;
        this.hint = hint;
    }
}

function json(data, status = 200, headers = {}) {
    return new Response(`${JSON.stringify(data, null, 2)}\n`, {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            ...headers,
        },
    });
}

async function github(env, path) {
    if (!env.GITHUB_TOKEN) {
        throw new HttpError(500, "GITHUB_TOKEN is not configured",
            "Run `npx wrangler secret put GITHUB_TOKEN` with a fine-grained token that has Actions: read on the repository.");
    }

    const response = await fetch(`${API}${path}`, {
        headers: {
            authorization: `Bearer ${env.GITHUB_TOKEN}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "bornes-releases-worker",
        },
    });

    if (response.ok) {
        return response;
    }
    if (response.status === 401 || response.status === 403) {
        throw new HttpError(502, `GitHub API returned ${response.status}`,
            `The GITHUB_TOKEN secret is invalid, expired, or missing the Actions: read permission on ${OWNER}/${REPO}.`);
    }
    if (response.status === 404) {
        throw new HttpError(404, "Repository or artifact not found",
            `Check that GITHUB_TOKEN can see ${OWNER}/${REPO}.`);
    }
    throw new HttpError(502, `GitHub API returned ${response.status}`);
}

async function listArtifacts(env, ctx) {
    const cache = caches.default;
    const key = new Request("https://bornes.internal/artifacts");

    const cached = await cache.match(key);
    if (cached) {
        return await cached.json();
    }

    const data = await (await github(env, `/repos/${OWNER}/${REPO}/actions/artifacts?per_page=100`)).json();

    const artifacts = (data.artifacts || [])
        .filter((artifact) => !artifact.expired)
        .map((artifact) => ({
            id: artifact.id,
            name: artifact.name,
            size: artifact.size_in_bytes,
            created: artifact.created_at,
            url: artifact.html_url,
        }))
        .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));

    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(artifacts), {
        headers: {
            "content-type": "application/json",
            "cache-control": `max-age=${CACHE_TTL}`,
        },
    })));

    return artifacts;
}

function latest(artifacts, kind) {
    return artifacts.find((artifact) => artifact.name.toLowerCase().endsWith(KINDS[kind])) || null;
}

function apkHeaders(artifact) {
    return {
        "content-type": APK_CONTENT_TYPE,
        "content-disposition": `attachment; filename="${artifact.name}"`,
        "content-length": String(artifact.size),
        "cache-control": "no-store",
        "x-artifact-name": artifact.name,
        "x-artifact-created-at": artifact.created,
    };
}

async function serveApk(request, env, kind, ctx) {
    const artifact = latest(await listArtifacts(env, ctx), kind);
    if (!artifact) {
        throw new HttpError(404, `No ${kind} APK is available yet`,
            "The CI run may still be in progress: the artifact shows up once the job uploads it.");
    }

    if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers: apkHeaders(artifact) });
    }

    const response = await github(env, `/repos/${OWNER}/${REPO}/actions/artifacts/${artifact.id}/zip`);

    // Stream the body
    return new Response(response.body, { status: 200, headers: apkHeaders(artifact) });
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g,
        (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

async function landing(env, ctx) {
    let artifacts = [];
    let problem = null;

    try {
        artifacts = await listArtifacts(env, ctx);
    } catch (error) {
        problem = error instanceof HttpError ? `${error.message}. ${error.hint ?? ""}` : String(error);
    }

    const rows = Object.keys(KINDS).map((kind) => {
        const artifact = latest(artifacts, kind);
        const link = `<a href="${BASE}/${kind}">${kind}</a>`;

        if (!artifact) {
            return `${link} no artefact found`;
        }
        const date = escapeHtml(artifact.created.slice(0, 16).replace("T", " "));
        return `${link}  ${escapeHtml(artifact.name)}  ${date} UTC`;
    }).join("\n");

    const banner = problem ? `error : ${escapeHtml(problem)}\n\n` : "";

    const html = `<!doctype html>
<html lang="fr">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bornes - dev build</title>
<pre>
Bornes - dev build

${banner}${rows}

<a href="${BASE}/latest">${BASE}/latest</a> - <a href="https://github.com/${OWNER}/${REPO}">${OWNER}/${REPO}</a>
</pre>
</html>`;

    return new Response(html, {
        headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
        },
    });
}

async function latestJson(env, ctx) {
    const artifacts = await listArtifacts(env, ctx);
    const body = { repository: `${OWNER}/${REPO}` };

    for (const kind of Object.keys(KINDS)) {
        const artifact = latest(artifacts, kind);
        body[kind] = artifact && {
            name: artifact.name,
            size: artifact.size,
            created: artifact.created,
            download: `${BASE}/${kind}`,
            artifact_url: artifact.url,
        };
    }

    return json(body);
}

/** "/bornes/Debug/", "/bornes/debug.apk", "/debug" all mean the same thing. */
function route(pathname) {
    let path = pathname.toLowerCase().replace(/\/+$/, "").replace(/\.apk$/, "");
    if (path.startsWith(BASE)) {
        path = path.slice(BASE.length);
    }
    return path.startsWith("/") ? path : `/${path}`;
}

export default {
    async fetch(request, env, ctx) {
        const path = route(new URL(request.url).pathname);

        try {
            if (request.method !== "GET" && request.method !== "HEAD") {
                return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD" });
            }

            if (path === "/") {
                return await landing(env, ctx);
            }
            if (path === "/latest") {
                return await latestJson(env, ctx);
            }
            if (path === "/health") {
                return json({ ok: true });
            }

            const kind = path.slice(1);
            if (Object.hasOwn(KINDS, kind)) {
                return await serveApk(request, env, kind, ctx);
            }

            return json({ error: "not found", routes: [`${BASE}/`, `${BASE}/debug`, `${BASE}/release`, `${BASE}/latest`] }, 404);
        } catch (error) {
            if (error instanceof HttpError) {
                return json({ error: error.message, hint: error.hint ?? null }, error.status);
            }
            console.error(error);
            return json({ error: "internal error" }, 500);
        }
    },
};
