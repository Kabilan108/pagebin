import {
  type ContentFile,
  type ContentManifest,
  type StoredFile,
  FILE_LIMIT,
  BUNDLE_LIMIT,
  FILE_COUNT_LIMIT,
  validPath,
  contentType,
  contentKind,
  manifestSource,
  filePathUrl,
} from "../shared/content";
import {
  cleanupExpiredLoginLinks,
  handleCreateLoginLink,
  hasAdminGoogleAllowlist,
  hasValidSessionSecret,
  isAllowedAdminGoogleIdentity,
  isFrameGrant,
  mintFrameGrant,
  mintSessionCookie,
  readSessionCookie,
  routeAuth,
  verifyFrameGrant,
  verifyGoogleIdToken,
  type AuthEnv,
  type FrameGrantBinding,
  type FrameGrantRoute,
  type SessionPayload,
} from "./auth";
import {
  citationNotFound,
  citationObjectKey,
  createPublisherCitations,
  deletePublisherCitation,
  getPublisherCitations,
  getViewerCitations,
  isCitationObjectKey,
  type CitationArtifact,
} from "./citations";
import { type PdfCitationsViewerConfig } from "./citations-ui";
import { dashboardHtml } from "./dashboard";
import {
  DASHBOARD_INDEX_KEY,
  EMPTY_REVIEW_COUNTS,
  readDashboardIndex,
  rebuildDashboardIndex,
  removeDashboardIndexEntry,
  summarizeReviewRecord,
  updateDashboardIndexThumbnail,
  updateDashboardIndexWatchLease,
  upsertDashboardIndexEntry,
  type DashboardIndex,
  type DashboardIndexEntry,
  type ReviewCountsSummary,
} from "./dashboard-index";
import { serveIconAsset } from "./icons";
import { NOT_FOUND_HTML } from "./not-found";
import { type ArtifactAttributes } from "../shared/attributes";
import { type ReviewMode } from "../shared/review";
import {
  applyTagEdit,
  migrateLegacyArtifactType,
  normalizeTags,
  sanitizeStoredTags,
  type TagEdit,
} from "../shared/tags";
import {
  createViewerComment,
  createViewerReply,
  deletePublisherComment,
  deleteViewerComment,
  deleteViewerReply,
  getPublisherReview,
  getViewerReview,
  isReviewObjectKey,
  patchViewerComment,
  patchViewerReply,
  putViewerDecision,
  readReviewRecordForIndex,
  replyAsPublisher,
  resolvePublisherComments,
  reviewNotFound,
  reviewObjectKey,
  type ReviewArtifact,
} from "./review";
import { frameScriptTag } from "./review-frame";
import { type ReviewViewerConfig } from "./review-ui";
import {
  renderDocumentViewerHtml,
  renderFileDownloadContent,
  renderMediaViewerHtml,
} from "./viewer";
import {
  PasskeyError,
  androidOriginsFromAssetLinks,
  cleanupExpiredChallenges,
  createAuthenticationOptions,
  createRegistrationOptions,
  deletePasskey,
  listPasskeys,
  serveAssetLinks,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationCredentialResponse,
  type RegistrationCredentialResponse,
} from "./passkeys";
import {
  TokenStoreConflictError,
  TokenValidationError,
  createToken,
  handleMobileExchange,
  handleTokenManagementRoute,
  verifyBearerToken,
} from "./tokens";

interface Env extends AuthEnv {
  ASSETS?: Fetcher;
  PAGEBIN_MAX_BYTES?: string;
  PAGEBIN_MAX_FILE_BYTES?: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
  PAGEBIN_CAPABILITY_KEY?: string;
  PAGEBIN_CAPABILITY_KEY_VERSION?: string;
  PAGEBIN_DEV_ADMIN_HOSTNAMES?: string;
  PAGEBIN_STAGE_ADMIN?: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
  PAGEBIN_GOOGLE_MOBILE_CLIENT_IDS?: string;
  PAGEBIN_WEBAUTHN_RP_ID?: string;
  PAGEBIN_ANDROID_ASSETLINKS?: string;
}

type ArtifactVisibility = "link" | "owner";

// shareExpiresAt only revokes link access; expiresAt still deletes the artifact.
interface ArtifactSharing {
  visibility: ArtifactVisibility;
  shareExpiresAt: string | null;
  archived: boolean;
}

interface ArtifactMetadata extends ArtifactSharing {
  id: string;
  filename: string;
  tokenHash: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  contentKey: string;
  contentSha256: string | null;
  versions: ArtifactVersion[];
  currentVersion: number;
  deletedAt?: string;
  attributes: ArtifactAttributes;
  encryptedToken?: EncryptedViewerToken | undefined;
}

interface ArtifactVersion {
  manifest?: ContentManifest | undefined;
  filename?: string;
  version: number;
  contentKey: string;
  contentSha256: string | null;
  size: number;
  createdAt: string;
}

interface ArtifactVersionSummary {
  version: number;
  size: number;
  createdAt: string;
  contentSha256: string | null;
  current: boolean;
}

interface EncryptedViewerToken {
  ciphertext: string;
  iv: string;
  keyVersion: string;
}

interface PublishPayload extends ArtifactSharing {
  id: string;
  url: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  revision: number;
  version: number;
  contentSha256: string;
  attributes: ArtifactAttributes;
}

interface ReissuePayload {
  id: string;
  url: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  revision: number;
}

interface UpdatePayload extends ArtifactSharing {
  id: string;
  filename: string;
  updatedAt: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  version: number;
  contentSha256: string | null;
  attributes: ArtifactAttributes;
  // Present only when the update reissued the viewer link.
  url?: string;
}

interface VersionPayload {
  id: string;
  updatedAt: string;
  size: number;
  revision: number;
  version: number;
  contentSha256: string | null;
  watchLeaseUntil?: string | null;
  // Lets an open viewer reload when link access ends or returns.
  ownerOnly: boolean;
}

interface ListedArtifact extends ArtifactSharing {
  id: string;
  filename: string;
  createdAt: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  contentSha256: string | null;
  attributes: ArtifactAttributes;
}

interface ArtifactDetail extends ListedArtifact {
  updatedAt: string;
  version: number;
  versions: ArtifactVersionSummary[];
  manifest?: ContentManifest | undefined;
}

interface StoredArtifactMetadata {
  metadata: ArtifactMetadata;
  etag: string;
}

type SandboxMode = "standard" | "strict";

type FileRoute = "raw" | "download" | "frame";

interface UploadedFile {
  name: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;

const MAX_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;

const ORPHAN_CONTENT_GRACE_MS = 60 * 60 * 1000;

const MAX_ARTIFACT_VERSIONS = 10;

const METADATA_READ_CONCURRENCY = 6;

const IMMUTABLE_PRIVATE_CACHE = "private, max-age=604800, immutable, no-transform";

const MAX_THUMBNAIL_BYTES = 256 * 1024;

const MAX_MEDIA_DURATION_SECONDS = 86400 * 30;

const STANDARD_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";

const STANDARD_IFRAME_PERMISSIONS = "clipboard-write; fullscreen";

const USERCONTENT_LABEL_PLACEHOLDER = "{label}";

const FRAME_PATH = /^\/frame\/([^/]+)\/([^/]+)\/v\/([1-9]\d*)(?:\/(.+))?$/;

const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      console.error(error);

      return json({ error: "Internal server error." }, 500);
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    await cleanupExpiredArtifacts(env);
    await cleanupExpiredLoginLinks(env);
    await cleanupExpiredChallenges(env.ARTIFACTS);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const hostname = url.hostname;

  if (isUsercontentHostname(hostname, env)) {
    return routeUsercontent(request, env, url);
  }

  if (
    request.method === "GET" &&
    url.pathname === "/.well-known/assetlinks.json" &&
    hostname !== "api.page-bin.com"
  ) {
    return serveAssetLinks(env.PAGEBIN_ANDROID_ASSETLINKS);
  }

  if (
    url.pathname.startsWith("/pdfjs/") &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    if (!env.ASSETS) return siteNotFound();
    const asset = await env.ASSETS.fetch(request);
    const headers = secureHeaders(asset.headers);
    // Reader assets are public code. Revalidate their ETags instead of downloading
    // the PDF engine again every time a protected document is opened.
    headers.set("Cache-Control", "public, max-age=0, must-revalidate");
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    );

    return new Response(asset.body, { status: asset.status, headers });
  }

  if (
    request.method === "GET" &&
    (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico")
  ) {
    return servePagebinLogo(request, env);
  }

  const iconMatch = /^\/icons\/([a-z0-9-]+)\.svg$/.exec(url.pathname);

  if (request.method === "GET" && iconMatch?.[1]) {
    if (iconMatch[1] === "pagebin") {
      return servePagebinLogo(request, env);
    }

    return serveIconAsset(iconMatch[1]) ?? siteNotFound();
  }

  if (isAdminHostname(hostname, env)) {
    if (url.pathname === "/auth/mobile/exchange") {
      return handleMobileExchangeRoute(request, env);
    }

    const passkeyAuthResponse = await routePasskeyAuth(request, env, url, hostname);

    if (passkeyAuthResponse) {
      return passkeyAuthResponse;
    }

    const authResponse = await routeAuth(request, env, url, {
      hasPasskeys: async () => {
        try {
          return (await listPasskeys(env.ARTIFACTS)).length > 0;
        } catch (error) {
          console.error("Failed to check passkey availability for login page.", error);

          return false;
        }
      },
    });

    if (authResponse) {
      return authResponse;
    }

    if (request.method === "POST" && url.pathname === "/api/auth/login-link") {
      return handleCreateLoginLink(request, env, url);
    }

    const dashboardResponse = await routeDashboard(request, env, url, hostname);

    if (dashboardResponse) {
      return dashboardResponse;
    }

    if (hostname === "admin.page-bin.com") {
      return siteNotFound();
    }
  }

  const publicVersionPath =
    /^\/api\/artifacts\/[^/]+\/(?:versions?|rollback)\/[^/]+$/.test(url.pathname) ||
    /^\/api\/artifacts\/[^/]+\/manifest\/[^/]+(?:\/v\/[1-9]\d*)?$/.test(url.pathname) ||
    isPublicReviewRequest(request, url.pathname) ||
    isPublicCitationRequest(request, url.pathname);

  if (
    hostname === "page-bin.com" &&
    ((url.pathname.startsWith("/api/") && !publicVersionPath) ||
      url.pathname === "/auth/mobile/exchange")
  ) {
    return misdirected();
  }

  if (
    hostname === "api.page-bin.com" &&
    (url.pathname === "/" ||
      url.pathname.startsWith("/p/") ||
      url.pathname.startsWith("/raw/") ||
      url.pathname.startsWith("/frame/") ||
      url.pathname.startsWith("/download/"))
  ) {
    return misdirected();
  }

  if (hostname === "api.page-bin.com" && url.pathname === "/auth/mobile/exchange") {
    return handleMobileExchangeRoute(request, env);
  }

  if (request.method === "GET" && url.pathname === "/robots.txt") {
    return text("User-agent: *\nDisallow: /\n", 200, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/login-link") {
    return handleCreateLoginLink(request, env, url);
  }

  if (url.pathname === "/api/uploads" || url.pathname.startsWith("/api/uploads/")) {
    if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized." }, 401);

    return routeUpload(request, env, url);
  }

  const reviewResponse = await routeReviewRequest(request, env, url, hostname);

  if (reviewResponse) return reviewResponse;

  const citationResponse = await routeCitationRequest(request, env, url, hostname);

  if (citationResponse) return citationResponse;

  const manifestMatch = /^\/api\/artifacts\/([^/]+)\/manifest\/([^/]+)(?:\/v\/([1-9]\d*))?$/.exec(
    url.pathname,
  );

  if (request.method === "GET" && manifestMatch) {
    const metadata = await readCapabilityMetadata(
      request,
      env,
      hostname,
      manifestMatch[1]!,
      manifestMatch[2]!,
      null,
    );

    if (metadata === "owner-only") return json({ error: "Unauthorized." }, 401);

    if (!metadata) return siteNotFound();

    const entry = manifestMatch[3]
      ? metadata.versions.find((v) => v.version === Number(manifestMatch[3]))
      : artifactHead(metadata);

    if (!entry?.manifest) return notFound();

    return json({
      version: entry.version,
      revision: metadata.revision,
      manifest: {
        ...entry.manifest,
        files: entry.manifest.files.map(({ path, contentType, size, sha256 }) => ({
          path,
          contentType,
          size,
          sha256,
        })),
      },
    });
  }

  const fileMatch = url.pathname.match(
    /^\/(raw|download)\/([^/]+)\/([^/]+)(?:\/v\/([1-9]\d*)(?:\/(.+))?)?$/,
  );

  if ((request.method === "GET" || request.method === "HEAD") && fileMatch) {
    const metadata = await readCapabilityMetadata(
      request,
      env,
      hostname,
      fileMatch[2]!,
      fileMatch[3]!,
      fileMatch[1] === "raw" && fileMatch[4] ? Number(fileMatch[4]) : null,
    );

    if (!metadata || metadata === "owner-only") return siteNotFound();

    const entry = fileMatch[4]
      ? metadata.versions.find((v) => v.version === Number(fileMatch[4]))
      : artifactHead(metadata);

    if (!entry) return siteNotFound();

    if (entry.manifest || fileMatch[1] === "download" || request.method === "HEAD")
      return serveFile(
        request,
        env,
        metadata,
        entry,
        fileMatch[5],
        fileMatch[1] === "download" ? "download" : "raw",
      );
  }

  if ((request.method === "GET" || request.method === "HEAD") && FRAME_PATH.test(url.pathname)) {
    return serveFrame(request, env, url);
  }

  if (request.method === "POST" && url.pathname === "/api/publish") {
    return publish(request, env);
  }

  if (request.method === "GET" && url.pathname === "/api/artifacts") {
    return listArtifacts(request, env);
  }

  if (request.method === "GET" && url.pathname === "/api/capabilities") {
    return capabilities(request, env);
  }

  const updateMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/content$/);

  if (request.method === "PUT" && updateMatch?.[1]) {
    return updateArtifactContent(request, env, updateMatch[1]);
  }

  const reissueMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/reissue$/);

  if (request.method === "POST" && reissueMatch?.[1]) {
    return reissueArtifact(request, env, reissueMatch[1]);
  }

  const rollbackMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/rollback$/);

  if (request.method === "POST" && rollbackMatch?.[1]) {
    return rollbackArtifact(request, env, rollbackMatch[1]);
  }

  const ownerRollbackMatch = /^\/api\/artifacts\/([^/]+)\/rollback\/([^/]+)$/.exec(url.pathname);

  if (request.method === "POST" && ownerRollbackMatch?.[1] && ownerRollbackMatch[2]) {
    const [id, token] = [ownerRollbackMatch[1], ownerRollbackMatch[2]];
    const metadata = await readAuthorizedMetadata(env, id, token);

    if (!metadata) return notFound();

    const ownerAuth = await authorizeDashboard(request, env, hostname);

    if (!ownerAuth.authorized) {
      return json({ error: "Unauthorized." }, 401);
    }

    if (!hasDashboardMutationHeader(request)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return withRefreshedSessionCookie(
      await dashboardRollbackRequest(request, env, id, metadata.tokenHash),
      ownerAuth.refreshedCookie,
    );
  }

  const watchLeaseMatch = /^\/api\/artifacts\/([^/]+)\/watch-lease$/.exec(url.pathname);

  if ((request.method === "POST" || request.method === "DELETE") && watchLeaseMatch?.[1]) {
    return updateWatchLease(request, env, watchLeaseMatch[1]);
  }

  const versionsMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/versions\/([^/]+)$/);

  if (request.method === "GET" && versionsMatch?.[1] && versionsMatch[2]) {
    return artifactVersions(request, env, hostname, versionsMatch[1], versionsMatch[2]);
  }

  const versionMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/version\/([^/]+)$/);

  if (request.method === "GET" && versionMatch?.[1] && versionMatch[2]) {
    return artifactVersion(request, env, hostname, versionMatch[1], versionMatch[2]);
  }

  const deleteMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)$/);

  if (request.method === "GET" && deleteMatch?.[1]) {
    return getArtifact(request, env, deleteMatch[1]);
  }

  if (request.method === "PATCH" && deleteMatch?.[1]) {
    return updateArtifactMetadata(request, env, deleteMatch[1]);
  }

  if (request.method === "DELETE" && deleteMatch?.[1]) {
    return deleteArtifact(request, env, deleteMatch[1]);
  }

  const pinnedViewerMatch = url.pathname.match(/^\/p\/([^/]+)\/([^/]+)\/v\/([^/]+)$/);

  if (
    request.method === "GET" &&
    pinnedViewerMatch?.[1] &&
    pinnedViewerMatch[2] &&
    pinnedViewerMatch[3]
  ) {
    return servePinnedViewer(
      request,
      env,
      hostname,
      pinnedViewerMatch[1],
      pinnedViewerMatch[2],
      pinnedViewerMatch[3],
    );
  }

  const viewerMatch = url.pathname.match(/^\/p\/([^/]+)\/([^/]+)$/);

  if (request.method === "GET" && viewerMatch?.[1] && viewerMatch[2]) {
    return serveViewer(request, env, hostname, viewerMatch[1], viewerMatch[2]);
  }

  const pinnedRawMatch = url.pathname.match(/^\/raw\/([^/]+)\/([^/]+)\/v\/([^/]+)$/);

  if (request.method === "GET" && pinnedRawMatch?.[1] && pinnedRawMatch[2] && pinnedRawMatch[3]) {
    return servePinnedRaw(
      request,
      env,
      hostname,
      pinnedRawMatch[1],
      pinnedRawMatch[2],
      pinnedRawMatch[3],
    );
  }

  const rawMatch = url.pathname.match(/^\/raw\/([^/]+)\/([^/]+)$/);

  if (request.method === "GET" && rawMatch?.[1] && rawMatch[2]) {
    return serveRaw(request, env, hostname, rawMatch[1], rawMatch[2]);
  }

  return url.pathname.startsWith("/api/") || hostname === "api.page-bin.com"
    ? notFound()
    : siteNotFound();
}

async function routeDashboard(
  request: Request,
  env: Env,
  url: URL,
  hostname: string,
): Promise<Response | null> {
  const isDashboardApiPath = url.pathname.startsWith("/api/dashboard/");
  const isDashboardPath = url.pathname === "/" || isDashboardApiPath;

  if (!isDashboardPath) {
    return null;
  }

  const auth = await authorizeDashboard(request, env, hostname, {
    allowBearer: isDashboardApiPath,
  });

  if (!auth.authorized) {
    if (request.method === "GET" && url.pathname === "/") {
      const loginLocation = url.search
        ? `/auth/login?next=${encodeURIComponent(`/${url.search}`)}`
        : "/auth/login";

      return new Response(null, {
        status: 302,
        headers: secureHeaders({ Location: loginLocation }),
      });
    }

    return json({ error: "Unauthorized." }, 401);
  }

  return withRefreshedSessionCookie(
    await dispatchDashboard(request, env, url, auth.source),
    auth.refreshedCookie,
  );
}

async function dispatchDashboard(
  request: Request,
  env: Env,
  url: URL,
  authSource: DashboardAuthSource,
): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/") {
    return serveDashboard();
  }

  if (
    url.pathname === "/api/dashboard/tokens" ||
    url.pathname.startsWith("/api/dashboard/tokens/")
  ) {
    if (
      (request.method === "POST" || request.method === "DELETE") &&
      !isDashboardMutationAllowed(request, authSource)
    ) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    const tokenResponse = await handleTokenManagementRoute(request, env.ARTIFACTS, url.pathname);

    if (tokenResponse) {
      return tokenResponse;
    }
  }

  if (
    url.pathname === "/api/dashboard/passkeys" ||
    url.pathname.startsWith("/api/dashboard/passkeys/")
  ) {
    return handleDashboardPasskeysRoute(request, env, url.pathname, authSource);
  }

  if (request.method === "GET" && url.pathname === "/api/dashboard/artifacts") {
    return dashboardArtifacts(request, env, url);
  }

  const thumbnailMatch = /^\/api\/dashboard\/artifacts\/([^/]+)\/thumbnail$/.exec(url.pathname);

  if (thumbnailMatch?.[1]) {
    const id = thumbnailMatch[1];

    if (!isValidId(id)) return notFound();

    if (request.method === "GET" || request.method === "HEAD") {
      return serveDashboardThumbnail(request, env, id, url);
    }

    if (request.method === "PUT") {
      if (!isDashboardMutationAllowed(request, authSource)) {
        return json({ error: "Missing dashboard mutation header." }, 403);
      }

      return putDashboardThumbnail(request, env, id, url);
    }
  }

  const mediaMatch = /^\/api\/dashboard\/artifacts\/([^/]+)\/media$/.exec(url.pathname);

  if ((request.method === "GET" || request.method === "HEAD") && mediaMatch?.[1]) {
    const id = mediaMatch[1];

    if (!isValidId(id)) return notFound();
    const stored = await readStoredMetadata(env, id);

    if (
      !stored ||
      stored.metadata.deletedAt ||
      (stored.metadata.expiresAt && Date.now() >= Date.parse(stored.metadata.expiresAt))
    )
      return notFound();

    const entry = artifactHead(stored.metadata);

    if (isDocumentEntry(entry)) return json({ error: "Document previews use the viewer." }, 400);

    const download = url.searchParams.get("download") === "1";

    const immutable = !download && url.searchParams.get("v") === mediaVersionToken(stored.metadata);

    return serveFile(
      request,
      env,
      stored.metadata,
      entry,
      undefined,
      download ? "download" : "raw",
      immutable ? IMMUTABLE_PRIVATE_CACHE : undefined,
    );
  }

  const linkMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)\/(link|open)$/);

  if (request.method === "GET" && linkMatch?.[1] && linkMatch[2]) {
    return dashboardArtifactLink(request, env, linkMatch[1], linkMatch[2] === "open");
  }

  const reissueMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)\/reissue$/);

  if (request.method === "POST" && reissueMatch?.[1]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardManagementRequest(request, env, reissueMatch[1], "reissue");
  }

  const rollbackMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)\/rollback$/);

  if (request.method === "POST" && rollbackMatch?.[1]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardRollbackRequest(request, env, rollbackMatch[1]);
  }

  const reviewMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)\/review$/);

  if (request.method === "PATCH" && reviewMatch?.[1]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardMetadataRequest(request, env, reviewMatch[1], DASHBOARD_REVIEW_KEYS);
  }

  const sharingMatch = /^\/api\/dashboard\/artifacts\/([^/]+)\/(visibility|archive)$/.exec(
    url.pathname,
  );

  if (request.method === "PATCH" && sharingMatch?.[1] && sharingMatch[2]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardMetadataRequest(
      request,
      env,
      sharingMatch[1],
      sharingMatch[2] === "archive" ? DASHBOARD_ARCHIVE_KEYS : DASHBOARD_VISIBILITY_KEYS,
    );
  }

  const tagsMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)\/tags$/);

  if (request.method === "PATCH" && tagsMatch?.[1]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardTagsRequest(request, env, tagsMatch[1]);
  }

  const artifactMatch = url.pathname.match(/^\/api\/dashboard\/artifacts\/([^/]+)$/);

  if (request.method === "DELETE" && artifactMatch?.[1]) {
    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return dashboardManagementRequest(request, env, artifactMatch[1], "delete");
  }

  return notFound();
}

function hasDashboardMutationHeader(request: Request): boolean {
  return request.headers.get("X-PageBin-Dashboard") === "1";
}

function isDashboardMutationAllowed(request: Request, authSource: DashboardAuthSource): boolean {
  return authSource === "bearer" || hasDashboardMutationHeader(request);
}

async function handleMobileExchangeRoute(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return handleMobileExchange(request, env.ARTIFACTS, {
      verifyIdToken: async () => null,
      isAllowedAdmin: () => false,
    });
  }

  const expectedAudiences = configuredGoogleMobileAudiences(env);

  if (expectedAudiences.length === 0 || !hasAdminGoogleAllowlist(env)) {
    return json({ error: "Google mobile authentication is not configured." }, 503);
  }

  return handleMobileExchange(request, env.ARTIFACTS, {
    verifyIdToken: (idToken) => verifyGoogleIdToken(idToken, { expectedAudiences }),
    isAllowedAdmin: (claims) => isAllowedAdminGoogleIdentity(claims, env),
  });
}

function configuredGoogleMobileAudiences(env: Env): string[] {
  const raw = [
    env.PAGEBIN_GOOGLE_CLIENT_ID ?? "",
    ...(env.PAGEBIN_GOOGLE_MOBILE_CLIENT_IDS ?? "").split(","),
  ];

  const seen = new Set<string>();
  const audiences: string[] = [];

  for (const value of raw) {
    const trimmed = value.trim();

    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      audiences.push(trimmed);
    }
  }

  return audiences;
}

const MAX_PASSKEY_JSON_BYTES = 64 * 1024;

const MAX_PASSKEY_DEVICE_NAME_LENGTH = 80;

const MAX_PASSKEY_DEVICE_EXPIRY_DAYS = 3650;

const DEFAULT_PASSKEY_DEVICE_EXPIRY_DAYS = 180;

const PASSKEY_DEVICE_UNSAFE_NAME_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

class PasskeyRouteRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413,
  ) {
    super(message);
    this.name = "PasskeyRouteRequestError";
  }
}

function resolveWebAuthnRpId(url: URL, env: Env): string | null {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const rawConfigured = env.PAGEBIN_WEBAUTHN_RP_ID?.trim();

  if (!rawConfigured) {
    return host;
  }

  const configured = rawConfigured.toLowerCase().replace(/\.+$/, "");

  if (!configured || configured.startsWith(".")) {
    return isLocalDevHostname(host) ? host : null;
  }

  if (host === configured || host.endsWith(`.${configured}`)) {
    return configured;
  }

  if (isLocalDevHostname(host)) {
    return host;
  }

  return null;
}

async function handlePasskeyRouteErrors(action: () => Promise<Response>): Promise<Response> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof PasskeyError ||
      error instanceof PasskeyRouteRequestError ||
      error instanceof TokenValidationError ||
      error instanceof TokenStoreConflictError
    ) {
      return json({ error: error.message }, error.status);
    }

    throw error;
  }
}

async function handleDashboardPasskeysRoute(
  request: Request,
  env: Env,
  pathname: string,
  authSource: DashboardAuthSource,
): Promise<Response> {
  if (pathname === "/api/dashboard/passkeys") {
    if (request.method !== "GET") {
      return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
    }

    return handlePasskeyRouteErrors(async () => {
      const passkeys = await listPasskeys(env.ARTIFACTS);

      return json({ passkeys }, 200);
    });
  }

  const deleteMatch = /^\/api\/dashboard\/passkeys\/([^/]+)$/.exec(pathname);

  if (deleteMatch?.[1]) {
    if (request.method !== "DELETE") {
      return json({ error: "Method not allowed." }, 405, { Allow: "DELETE" });
    }

    if (!isDashboardMutationAllowed(request, authSource)) {
      return json({ error: "Missing dashboard mutation header." }, 403);
    }

    return handlePasskeyRouteErrors(async () => {
      let id: string;

      try {
        id = decodeURIComponent(deleteMatch[1]!);
      } catch {
        throw new PasskeyRouteRequestError("Passkey id is not valid URL encoding.", 400);
      }

      if (!id.trim()) {
        throw new PasskeyRouteRequestError("Passkey id must not be empty.", 400);
      }

      const deleted = await deletePasskey(env.ARTIFACTS, id);

      if (!deleted) {
        return json({ error: "Passkey not found." }, 404);
      }

      return json({ deleted: true }, 200);
    });
  }

  return notFound();
}

async function routePasskeyAuth(
  request: Request,
  env: Env,
  url: URL,
  hostname: string,
): Promise<Response | null> {
  if (
    url.pathname === "/auth/passkeys/register/options" ||
    url.pathname === "/auth/passkeys/register/verify"
  ) {
    const auth = await authorizeDashboard(request, env, hostname, { allowBearer: true });

    if (!auth.authorized) {
      return json({ error: "Unauthorized." }, 401);
    }

    const respond = (response: Response): Response =>
      withRefreshedSessionCookie(response, auth.refreshedCookie);

    if (request.method !== "POST") {
      return respond(json({ error: "Method not allowed." }, 405, { Allow: "POST" }));
    }

    if (!isDashboardMutationAllowed(request, auth.source)) {
      return respond(json({ error: "Missing dashboard mutation header." }, 403));
    }

    const rpId = resolveWebAuthnRpId(url, env);

    if (!rpId) {
      return respond(
        json({ error: "WebAuthn relying party ID does not match request host." }, 400),
      );
    }

    if (url.pathname === "/auth/passkeys/register/options") {
      return respond(
        await handlePasskeyRouteErrors(async () => {
          const userName = auth.session?.email?.trim() || auth.session?.sub?.trim() || "admin";
          const userId = auth.session?.sub?.trim() || "pagebin-admin";

          const result = await createRegistrationOptions(env.ARTIFACTS, {
            rpId,
            rpName: "PageBin",
            origin: url.origin,
            userName,
            userId,
          });

          return json(result, 200);
        }),
      );
    }

    return respond(
      await handlePasskeyRouteErrors(async () => {
        const parsed = parsePasskeyRegisterVerifyBody(await readPasskeyJsonObject(request));

        const passkey = await verifyRegistrationResponse(env.ARTIFACTS, {
          challengeId: parsed.challengeId,
          name: parsed.name,
          response: parsed.response,
          expectedRpId: rpId,
          expectedOrigin: url.origin,
        });

        return json({ passkey }, 201);
      }),
    );
  }

  if (url.pathname === "/auth/passkeys/login/options") {
    if (request.method !== "POST") {
      return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
    }

    const rpId = resolveWebAuthnRpId(url, env);

    if (!rpId) {
      return json({ error: "WebAuthn relying party ID does not match request host." }, 400);
    }

    return handlePasskeyRouteErrors(async () => {
      if ((await listPasskeys(env.ARTIFACTS)).length === 0) {
        return json({ error: "No passkeys registered." }, 404);
      }

      const result = await createAuthenticationOptions(env.ARTIFACTS, {
        rpId,
        origin: url.origin,
      });

      return json(result, 200);
    });
  }

  if (url.pathname === "/auth/passkeys/login/verify") {
    if (request.method !== "POST") {
      return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
    }

    const rpId = resolveWebAuthnRpId(url, env);

    if (!rpId) {
      return json({ error: "WebAuthn relying party ID does not match request host." }, 400);
    }

    return handlePasskeyRouteErrors(async () => {
      const parsed = parsePasskeyLoginVerifyBody(await readPasskeyJsonObject(request));

      if (parsed.mode === "session" && !hasValidSessionSecret(env)) {
        return json({ error: "Session authentication is not configured." }, 503);
      }

      const passkey = await verifyAuthenticationResponse(env.ARTIFACTS, {
        challengeId: parsed.challengeId,
        response: parsed.response,
        expectedRpId: rpId,
        expectedOrigin: url.origin,
        ...(parsed.mode === "device"
          ? {
              additionalAllowedOrigins: androidOriginsFromAssetLinks(
                env.PAGEBIN_ANDROID_ASSETLINKS,
              ),
            }
          : {}),
      });

      if (parsed.mode === "device") {
        const deviceName =
          parsed.deviceName || passkey.name.slice(0, MAX_PASSKEY_DEVICE_NAME_LENGTH).trim();

        const created = await createToken(env.ARTIFACTS, {
          name: deviceName,
          kind: "device",
          scopes: ["admin", "publish"],
          expiresInDays:
            parsed.expiresInDays === undefined
              ? DEFAULT_PASSKEY_DEVICE_EXPIRY_DAYS
              : parsed.expiresInDays,
        });

        return json({ token: created.token, record: created.record, passkey }, 201);
      }

      const sessionCookie = await mintSessionCookie(request, env, {
        sub: `passkey:${passkey.id}`,
      });

      const headers = secureHeaders({ "Content-Type": "application/json; charset=utf-8" });
      headers.append("Set-Cookie", sessionCookie);

      return new Response(JSON.stringify({ ok: true, passkey }), { status: 200, headers });
    });
  }

  return null;
}

// Validate untrusted JSON payloads for WebAuthn passkey registration and login routes.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
async function readPasskeyJsonObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readBoundedBytes(request.body, MAX_PASSKEY_JSON_BYTES);

  if ("tooLarge" in body) {
    throw new PasskeyRouteRequestError("Request body is too large.", 413);
  }

  let raw: string;

  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body.bytes);
  } catch {
    throw new PasskeyRouteRequestError("Request body must be valid UTF-8 JSON.", 400);
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PasskeyRouteRequestError("Request body must be valid JSON.", 400);
  }

  if (!isPlainObject(parsed)) {
    throw new PasskeyRouteRequestError("Request body must be a JSON object.", 400);
  }

  return parsed;
}

function hasOnlyPasskeyBodyKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

interface ParsedPasskeyRegisterVerifyBody {
  challengeId: string;
  name: string;
  response: RegistrationCredentialResponse;
}

interface ParsedPasskeyLoginVerifyBody {
  challengeId: string;
  response: AuthenticationCredentialResponse;
  mode: "session" | "device";
  deviceName?: string;
  expiresInDays?: number | null;
}

function parsePasskeyRegisterVerifyBody(
  body: Record<string, unknown>,
): ParsedPasskeyRegisterVerifyBody {
  if (!hasOnlyPasskeyBodyKeys(body, ["challengeId", "name", "response"])) {
    throw new PasskeyRouteRequestError(
      "Request body may only contain challengeId, name, and response.",
      400,
    );
  }

  if (typeof body.challengeId !== "string") {
    throw new PasskeyRouteRequestError("challengeId must be a string.", 400);
  }

  if (typeof body.name !== "string") {
    throw new PasskeyRouteRequestError("name must be a string.", 400);
  }

  if (!isPlainObject(body.response)) {
    throw new PasskeyRouteRequestError("response must be an object.", 400);
  }

  const cred = body.response;

  if (
    typeof cred.id !== "string" ||
    typeof cred.rawId !== "string" ||
    !isPlainObject(cred.response)
  ) {
    throw new PasskeyRouteRequestError(
      "response must include string id, string rawId, and response object.",
      400,
    );
  }

  const inner = cred.response;

  if (typeof inner.clientDataJSON !== "string" || typeof inner.attestationObject !== "string") {
    throw new PasskeyRouteRequestError(
      "response.response must include string clientDataJSON and attestationObject.",
      400,
    );
  }

  let transports: string[] | undefined;

  if (Object.hasOwn(inner, "transports") && inner.transports !== undefined) {
    if (
      !Array.isArray(inner.transports) ||
      !inner.transports.every((item): item is string => typeof item === "string")
    ) {
      throw new PasskeyRouteRequestError(
        "response.response.transports must be an array of strings.",
        400,
      );
    }

    transports = inner.transports;
  }

  return {
    challengeId: body.challengeId,
    name: body.name,
    response: {
      id: cred.id,
      rawId: cred.rawId,
      response: {
        clientDataJSON: inner.clientDataJSON,
        attestationObject: inner.attestationObject,
        ...(transports === undefined ? {} : { transports }),
      },
    },
  };
}

function parsePasskeyLoginVerifyBody(body: Record<string, unknown>): ParsedPasskeyLoginVerifyBody {
  if (
    !hasOnlyPasskeyBodyKeys(body, [
      "challengeId",
      "response",
      "mode",
      "deviceName",
      "expiresInDays",
    ])
  ) {
    throw new PasskeyRouteRequestError(
      "Request body may only contain challengeId, response, mode, deviceName, and expiresInDays.",
      400,
    );
  }

  if (typeof body.challengeId !== "string") {
    throw new PasskeyRouteRequestError("challengeId must be a string.", 400);
  }

  let mode: "session" | "device" = "session";

  if (Object.hasOwn(body, "mode") && body.mode !== undefined) {
    if (body.mode !== "session" && body.mode !== "device") {
      throw new PasskeyRouteRequestError('mode must be "session" or "device".', 400);
    }

    mode = body.mode;
  }

  let deviceName: string | undefined;

  if (Object.hasOwn(body, "deviceName") && body.deviceName !== undefined) {
    if (typeof body.deviceName !== "string") {
      throw new PasskeyRouteRequestError("deviceName must be a string.", 400);
    }

    const trimmed = body.deviceName.trim();

    if (
      trimmed.length > MAX_PASSKEY_DEVICE_NAME_LENGTH ||
      PASSKEY_DEVICE_UNSAFE_NAME_PATTERN.test(trimmed)
    ) {
      throw new PasskeyRouteRequestError(
        `deviceName must be at most ${MAX_PASSKEY_DEVICE_NAME_LENGTH} printable characters without control characters.`,
        400,
      );
    }

    if (trimmed.length > 0) {
      deviceName = trimmed;
    }
  }

  let expiresInDays: number | null | undefined;

  if (Object.hasOwn(body, "expiresInDays") && body.expiresInDays !== undefined) {
    if (
      body.expiresInDays !== null &&
      (typeof body.expiresInDays !== "number" ||
        !Number.isSafeInteger(body.expiresInDays) ||
        body.expiresInDays < 1 ||
        body.expiresInDays > MAX_PASSKEY_DEVICE_EXPIRY_DAYS)
    ) {
      throw new PasskeyRouteRequestError(
        `expiresInDays must be null or an integer between 1 and ${MAX_PASSKEY_DEVICE_EXPIRY_DAYS}.`,
        400,
      );
    }

    expiresInDays = body.expiresInDays;
  }

  if (!isPlainObject(body.response)) {
    throw new PasskeyRouteRequestError("response must be an object.", 400);
  }

  const cred = body.response;

  if (
    typeof cred.id !== "string" ||
    typeof cred.rawId !== "string" ||
    !isPlainObject(cred.response)
  ) {
    throw new PasskeyRouteRequestError(
      "response must include string id, string rawId, and response object.",
      400,
    );
  }

  const inner = cred.response;

  if (
    typeof inner.clientDataJSON !== "string" ||
    typeof inner.authenticatorData !== "string" ||
    typeof inner.signature !== "string"
  ) {
    throw new PasskeyRouteRequestError(
      "response.response must include string clientDataJSON, authenticatorData, and signature.",
      400,
    );
  }

  let userHandle: string | null | undefined;

  if (Object.hasOwn(inner, "userHandle") && inner.userHandle !== undefined) {
    if (inner.userHandle !== null && typeof inner.userHandle !== "string") {
      throw new PasskeyRouteRequestError(
        "response.response.userHandle must be a string or null.",
        400,
      );
    }

    userHandle = inner.userHandle;
  }

  return {
    challengeId: body.challengeId,
    mode,
    ...(deviceName === undefined ? {} : { deviceName }),
    ...(expiresInDays === undefined ? {} : { expiresInDays }),
    response: {
      id: cred.id,
      rawId: cred.rawId,
      response: {
        clientDataJSON: inner.clientDataJSON,
        authenticatorData: inner.authenticatorData,
        signature: inner.signature,
        ...(userHandle === undefined ? {} : { userHandle }),
      },
    },
  };
}
// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type

function isAdminHostname(hostname: string, env: Env): boolean {
  return (
    hostname === "admin.page-bin.com" ||
    (env.PAGEBIN_STAGE_ADMIN === "1" &&
      hostname !== "page-bin.com" &&
      hostname !== "api.page-bin.com") ||
    isLocalDevHostname(hostname) ||
    devAdminHostnames(env).includes(hostname)
  );
}

function isLocalDevHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function devAdminHostnames(env: Env): string[] {
  return (env.PAGEBIN_DEV_ADMIN_HOSTNAMES ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

async function dashboardArtifacts(request: Request, env: Env, url: URL): Promise<Response> {
  const search = url.searchParams.get("search")?.trim().toLowerCase() ?? "";
  const project = url.searchParams.get("project")?.trim() ?? "";
  const sourceHost = url.searchParams.get("sourceHost")?.trim() ?? "";
  const now = Date.now();

  const stored = await readDashboardIndex(env.ARTIFACTS);
  const loaded = stored ?? (await rebuildDashboardIndexFromStorage(env));
  const { index } = loaded;

  // A snapshot written before tag validation can still hold malformed tags.
  const page = Object.values(index.entries)
    .map((artifact) => ({
      ...artifact,
      attributes: normalizeStoredAttributes(artifact.attributes),
    }))
    .filter((artifact) => {
      const haystack = [
        artifact.filename,
        artifact.attributes.title,
        artifact.attributes.project,
        artifact.attributes.sourceHost,
        ...(artifact.attributes.tags ?? []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      return (
        (!search || haystack.includes(search)) &&
        (!project || artifact.attributes.project === project) &&
        (!sourceHost || artifact.attributes.sourceHost === sourceHost) &&
        (!artifact.expiresAt || now < Date.parse(artifact.expiresAt))
      );
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const etagSeed = `${loaded.etag ?? index.updatedAt}|${page.length}|${search}|${project}|${sourceHost}`;
  const etag = `W/"${(await sha256Hex(etagSeed)).slice(0, 24)}"`;

  if (etagHeaderMatches(request.headers.get("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers: secureHeaders({ ETag: etag }) });
  }

  return json({ artifacts: page, nextCursor: null, total: page.length }, 200, { ETag: etag });
}

function mediaVersionToken(metadata: ArtifactMetadata): string {
  return metadata.contentSha256 ?? String(metadata.revision);
}

function parseMediaDuration(raw: string | null | undefined): number | undefined | null {
  if (raw === null || raw === undefined || raw === "") return undefined;

  const value = Number(raw);

  if (!Number.isFinite(value) || value <= 0 || value > MAX_MEDIA_DURATION_SECONDS) {
    return null;
  }

  return Math.round(value * 100) / 100;
}

function isValidThumbnailContentType(value: string): value is "image/webp" | "image/jpeg" {
  return value === "image/webp" || value === "image/jpeg";
}

function isValidThumbnailBytes(bytes: Uint8Array, type: "image/webp" | "image/jpeg"): boolean {
  if (type === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }

  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ bytes: Uint8Array } | { tooLarge: true }> {
  if (!body) return { bytes: new Uint8Array(0) };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);

        return { tooLarge: true };
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { bytes: combined };
}

function isR2ObjectBody(value: R2Object | R2ObjectBody | null): value is R2ObjectBody {
  return value !== null && "body" in value;
}

async function serveDashboardThumbnail(
  request: Request,
  env: Env,
  id: string,
  url: URL,
): Promise<Response> {
  const isHead = request.method === "HEAD";

  const [stored, thumb]: [StoredArtifactMetadata | null, R2Object | R2ObjectBody | null] =
    await Promise.all([
      readStoredMetadata(env, id),
      isHead ? env.ARTIFACTS.head(thumbnailKey(id)) : env.ARTIFACTS.get(thumbnailKey(id)),
    ]);

  const cancelThumb = async (): Promise<void> => {
    if (isR2ObjectBody(thumb)) {
      await thumb.body.cancel().catch(() => undefined);
    }
  };

  if (
    !stored ||
    stored.metadata.deletedAt ||
    (stored.metadata.expiresAt && Date.now() >= Date.parse(stored.metadata.expiresAt))
  ) {
    await cancelThumb();

    return notFound();
  }

  const entry = artifactHead(stored.metadata);
  const kind = contentKind(entrypointFile(entry)?.contentType ?? "text/html");

  if (kind !== "image" && kind !== "video") {
    await cancelThumb();

    return notFound();
  }

  const version = mediaVersionToken(stored.metadata);

  if (!thumb || thumb.customMetadata?.version !== version) {
    await cancelThumb();

    return notFound();
  }

  const storedType = thumb.httpMetadata?.contentType ?? "image/webp";
  const resolvedType = isValidThumbnailContentType(storedType) ? storedType : "image/webp";
  const immutable = url.searchParams.get("v") === version;

  const headers = secureHeaders({
    "Content-Type": resolvedType,
    "Content-Length": String(thumb.size),
    ETag: thumb.httpEtag,
    "Content-Security-Policy": "sandbox; default-src 'none'",
  });

  if (immutable) {
    headers.set("Cache-Control", IMMUTABLE_PRIVATE_CACHE);
  }

  if (etagHeaderMatches(request.headers.get("If-None-Match"), thumb.httpEtag)) {
    await cancelThumb();

    return new Response(null, { status: 304, headers });
  }

  if (isHead || !isR2ObjectBody(thumb)) {
    return new Response(null, { status: 200, headers });
  }

  return new Response(thumb.body, { status: 200, headers });
}

async function putDashboardThumbnail(
  request: Request,
  env: Env,
  id: string,
  url: URL,
): Promise<Response> {
  const stored = await readStoredMetadata(env, id);

  if (
    !stored ||
    stored.metadata.deletedAt ||
    (stored.metadata.expiresAt && Date.now() >= Date.parse(stored.metadata.expiresAt))
  ) {
    return notFound();
  }

  const entry = artifactHead(stored.metadata);
  const kind = contentKind(entrypointFile(entry)?.contentType ?? "text/html");

  if (kind !== "image" && kind !== "video") {
    return json({ error: "Thumbnails are only supported for image and video artifacts." }, 400);
  }

  const version = mediaVersionToken(stored.metadata);

  if (url.searchParams.get("v") !== version) {
    return conflict();
  }

  const rawType =
    (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  if (!isValidThumbnailContentType(rawType)) {
    return json({ error: "Thumbnail Content-Type must be image/webp or image/jpeg." }, 415);
  }

  const parsedDuration = parseMediaDuration(url.searchParams.get("duration"));

  if (parsedDuration === null) {
    return json({ error: "Invalid duration." }, 400);
  }

  const mediaDuration = kind === "video" ? parsedDuration : undefined;
  const declaredLength = request.headers.get("Content-Length");

  if (declaredLength !== null) {
    const length = Number(declaredLength);

    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_THUMBNAIL_BYTES) {
      return json({ error: "Thumbnail must be between 1 byte and 256 KiB." }, 413);
    }
  }

  const body = await readBoundedBytes(request.body, MAX_THUMBNAIL_BYTES);

  if ("tooLarge" in body) {
    return json({ error: "Thumbnail exceeds the 256 KiB limit." }, 413);
  }

  if (body.bytes.byteLength === 0 || !isValidThumbnailBytes(body.bytes, rawType)) {
    return json({ error: "Invalid thumbnail image payload." }, 400);
  }

  const prior = await env.ARTIFACTS.head(thumbnailKey(id));
  const latest = await readStoredMetadata(env, id);

  if (
    !latest ||
    latest.metadata.deletedAt ||
    (latest.metadata.expiresAt && Date.now() >= Date.parse(latest.metadata.expiresAt)) ||
    mediaVersionToken(latest.metadata) !== version
  ) {
    return conflict();
  }

  if (prior?.customMetadata?.version === version) {
    const existingDuration = parseMediaDuration(prior.customMetadata.duration);

    const resolvedDuration =
      kind === "video" && existingDuration !== undefined && existingDuration !== null
        ? existingDuration
        : mediaDuration;

    await updateDashboardIndexThumbnail(env.ARTIFACTS, id, version, resolvedDuration).catch(
      (error) => invalidateDashboardIndex(env, error),
    );

    return json({
      id,
      thumbnailVersion: version,
      ...(resolvedDuration === undefined ? {} : { mediaDuration: resolvedDuration }),
    });
  }

  const customMetadata = {
    version,
    ...(mediaDuration === undefined ? {} : { duration: String(mediaDuration) }),
  };

  const written = await env.ARTIFACTS.put(thumbnailKey(id), body.bytes, {
    httpMetadata: { contentType: rawType },
    customMetadata,
    onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" },
  });

  if (!written) {
    return conflict();
  }

  await updateDashboardIndexThumbnail(env.ARTIFACTS, id, version, mediaDuration).catch((error) =>
    invalidateDashboardIndex(env, error),
  );

  return json({
    id,
    thumbnailVersion: version,
    ...(mediaDuration === undefined ? {} : { mediaDuration }),
  });
}

function toDashboardIndexEntry(
  metadata: ArtifactMetadata,
  counts: ReviewCountsSummary = EMPTY_REVIEW_COUNTS,
): DashboardIndexEntry {
  const entry = artifactHead(metadata);
  const contentType = entrypointFile(entry)?.contentType ?? "text/html";

  return {
    ...counts,
    id: metadata.id,
    filename: metadata.filename,
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    expiresAt: metadata.expiresAt,
    sandbox: metadata.sandbox,
    review: metadata.review,
    reviewMode: metadata.reviewMode,
    size: metadata.size,
    revision: metadata.revision,
    contentSha256: metadata.contentSha256,
    ...sharingFields(metadata),
    attributes: normalizeStoredAttributes(metadata.attributes),
    kind: contentKind(contentType),
    contentType,
    fileCount: entry.manifest?.files.length ?? 1,
    linkRecoverable: Boolean(metadata.encryptedToken),
    version: entry.version,
    versions: artifactVersionSummaries(metadata),
    watchLeaseUntil: null,
  };
}

function isDashboardSnapshotKey(key: string): boolean {
  return (
    key.endsWith("/metadata.json") ||
    key.endsWith("/review.json") ||
    key.endsWith("/watch-lease.json") ||
    key.endsWith("/thumbnail")
  );
}

async function listDashboardSnapshotEtags(env: Env): Promise<Map<string, string>> {
  const etags = new Map<string, string>();
  let cursor: string | undefined;

  do {
    const options: R2ListOptions = cursor
      ? { cursor, prefix: "artifacts/" }
      : { prefix: "artifacts/" };

    const result = await env.ARTIFACTS.list(options);

    cursor = result.truncated ? result.cursor : undefined;

    for (const object of result.objects) {
      if (isDashboardSnapshotKey(object.key)) {
        etags.set(object.key, object.etag);
      }
    }
  } while (cursor);

  return etags;
}

function etagMapsMatch(left: Map<string, string>, right: Map<string, string>): boolean {
  if (left.size !== right.size) return false;

  for (const [key, etag] of left) {
    if (right.get(key) !== etag) return false;
  }

  return true;
}

async function rebuildDashboardIndexFromStorage(
  env: Env,
): Promise<{ index: DashboardIndex; etag: string | null }> {
  let lastResult: { index: DashboardIndex; etag: string | null } | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const observedEtags = new Map<string, string>();
    const leaseKeys = new Set<string>();
    const thumbnailKeys = new Set<string>();
    const artifacts: ArtifactMetadata[] = [];
    let cursor: string | undefined;

    do {
      const options: R2ListOptions = cursor
        ? { cursor, prefix: "artifacts/" }
        : { prefix: "artifacts/" };

      const result = await env.ARTIFACTS.list(options);

      cursor = result.truncated ? result.cursor : undefined;

      for (const object of result.objects) {
        if (isDashboardSnapshotKey(object.key)) {
          observedEtags.set(object.key, object.etag);
        }

        if (object.key.endsWith("/watch-lease.json")) {
          leaseKeys.add(object.key);
        } else if (object.key.endsWith("/thumbnail")) {
          thumbnailKeys.add(object.key);
        }
      }

      artifacts.push(...(await readListedArtifactMetadata(env, result.objects, observedEtags)));
    } while (cursor);

    const entries = artifacts.map((metadata) => toDashboardIndexEntry(metadata));

    const leaseEntries = entries.filter(
      (entry) => entry.kind === "document" && leaseKeys.has(watchLeaseKey(entry.id)),
    );

    if (leaseEntries.length > 0) {
      let nextLease = 0;

      const readNextLease = async (): Promise<void> => {
        while (nextLease < leaseEntries.length) {
          const entry = leaseEntries[nextLease];
          nextLease += 1;

          if (!entry) continue;
          const lease = await readWatchLease(env, entry.id);

          if (lease.etag !== null) observedEtags.set(watchLeaseKey(entry.id), lease.etag);
          entry.watchLeaseUntil = lease.watchLeaseUntil;

          if (lease.updatedAt !== null) entry.watchLeaseUpdatedAt = lease.updatedAt;
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(METADATA_READ_CONCURRENCY, leaseEntries.length) },
          readNextLease,
        ),
      );
    }

    const thumbnailEntriesToHead = entries.filter(
      (entry) =>
        (entry.kind === "image" || entry.kind === "video") &&
        thumbnailKeys.has(thumbnailKey(entry.id)),
    );

    if (thumbnailEntriesToHead.length > 0) {
      let nextThumb = 0;

      const readNextThumbnail = async (): Promise<void> => {
        while (nextThumb < thumbnailEntriesToHead.length) {
          const entry = thumbnailEntriesToHead[nextThumb];
          nextThumb += 1;

          if (!entry) continue;

          const key = thumbnailKey(entry.id);
          const head = await env.ARTIFACTS.head(key);

          if (!head) continue;

          observedEtags.set(key, head.etag);

          if (head.customMetadata) {
            applyThumbnailCustomMetadata(entry, head.customMetadata);
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(METADATA_READ_CONCURRENCY, thumbnailEntriesToHead.length) },
          readNextThumbnail,
        ),
      );
    }

    const built = await rebuildDashboardIndex(env.ARTIFACTS, entries, {
      readReviewRecord: async (id) => {
        const loaded = await readReviewRecordForIndex(env, id);

        if (loaded) observedEtags.set(reviewObjectKey(id), loaded.etag);

        return loaded;
      },
      verifySnapshot: async () =>
        etagMapsMatch(observedEtags, await listDashboardSnapshotEtags(env)),
    });

    lastResult = { index: built.index, etag: built.etag };

    if (!built.stale) {
      return lastResult;
    }
  }

  return lastResult!;
}

async function indexDashboardUpdate(
  env: Env,
  metadata: ArtifactMetadata,
  previous: ArtifactMetadata | undefined,
): Promise<void> {
  const entry = toDashboardIndexEntry(metadata);

  const refreshCounts =
    previous !== undefined &&
    (metadata.reviewMode !== previous.reviewMode ||
      (metadata.review && !previous.review) ||
      entry.kind !==
        contentKind(entrypointFile(artifactHead(previous))?.contentType ?? "text/html"));

  if (refreshCounts && entry.kind === "document" && entry.review) {
    let loaded;

    try {
      loaded = await readReviewRecordForIndex(env, metadata.id);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        await invalidateDashboardIndex(env, error);

        return;
      }

      console.error(`Unable to parse the review for ${metadata.id}.`, error);
    }

    if (loaded) {
      Object.assign(entry, summarizeReviewRecord(loaded.record, entry.reviewMode));
      entry.reviewRev = loaded.record.rev ?? 0;
    }
  }

  await upsertDashboardIndexEntry(env.ARTIFACTS, entry, {
    preserveReviewCounts: previous !== undefined && !refreshCounts,
    requireExisting: previous !== undefined,
  }).catch((error) => invalidateDashboardIndex(env, error));
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- A caught storage failure is only logged.
async function invalidateDashboardIndex(env: Env, error: unknown): Promise<void> {
  console.error("Failed to maintain the dashboard index after committing metadata.", error);

  await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY).catch((deleteError) => {
    console.error("Failed to invalidate the dashboard index.", deleteError);
  });
}

async function dashboardArtifactLink(
  request: Request,
  env: Env,
  id: string,
  redirect: boolean,
): Promise<Response> {
  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt || !stored.metadata.encryptedToken) {
    return json({ error: "This artifact has no recoverable viewer URL. Reissue it first." }, 409);
  }

  const token = await decryptViewerToken(env, id, stored.metadata.encryptedToken);

  if (!token || !constantTimeEqual(await sha256Hex(token), stored.metadata.tokenHash)) {
    return json(
      { error: "The viewer URL could not be recovered. Reissue it to create a new link." },
      409,
    );
  }

  const url = `${publicOrigin(request, env)}/p/${id}/${token}`;

  if (redirect) {
    return new Response(null, { status: 303, headers: secureHeaders({ Location: url }) });
  }

  return json({ id, url });
}

async function dashboardManagementRequest(
  request: Request,
  env: Env,
  id: string,
  action: "reissue" | "delete",
): Promise<Response> {
  return action === "reissue"
    ? reissueArtifact(request, env, id, true)
    : deleteArtifact(request, env, id, true);
}

async function dashboardRollbackRequest(
  request: Request,
  env: Env,
  id: string,
  expectedTokenHash?: string,
): Promise<Response> {
  return rollbackArtifact(request, env, id, expectedTokenHash, true);
}

const DASHBOARD_REVIEW_KEYS = ["review", "reviewMode", "reissue"];

const DASHBOARD_VISIBILITY_KEYS = ["visibility", "shareTtlSeconds"];

const DASHBOARD_ARCHIVE_KEYS = ["archived"];

// The dashboard changes review, visibility and archive settings through the publisher PATCH, one
// group per endpoint; TTL edits stay with the publisher API. Switching to owner rotates the link.
async function dashboardMetadataRequest(
  request: Request,
  env: Env,
  id: string,
  allowedKeys: string[],
): Promise<Response> {
  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Update body must be valid JSON." }, 400);
  }

  if (
    !isPlainObject(body) ||
    Object.keys(body).length === 0 ||
    Object.keys(body).some((key) => !allowedKeys.includes(key))
  ) {
    return json({ error: `Update body may contain only ${allowedKeys.join(", ")}.` }, 400);
  }

  const internalRequest = new Request(
    `${new URL(request.url).origin}/api/artifacts/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );

  return updateArtifactMetadata(internalRequest, env, id, true);
}

const DASHBOARD_TAG_ATTEMPTS = 3;

// The dashboard sends the delta from the tags it showed when the editor opened, so edits to other
// tags made meanwhile survive. Each attempt re-reads metadata; ETag races retry before a 409.
async function dashboardTagsRequest(request: Request, env: Env, id: string): Promise<Response> {
  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Tags update body must be valid JSON." }, 400);
  }

  const allowed = ["tags", "addTags", "removeTags"];

  if (
    !isPlainObject(body) ||
    Object.keys(body).length === 0 ||
    Object.keys(body).some((key) => !allowed.includes(key))
  ) {
    return json(
      {
        error:
          'Tags update body must be {"addTags": [...], "removeTags": [...]} or {"tags": [...]}.',
      },
      400,
    );
  }

  const serialized = JSON.stringify(body);
  let response = conflict();

  for (let attempt = 0; attempt < DASHBOARD_TAG_ATTEMPTS && response.status === 409; attempt += 1) {
    const internalRequest = new Request(
      `${new URL(request.url).origin}/api/artifacts/${encodeURIComponent(id)}`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: serialized },
    );

    response = await updateArtifactMetadata(internalRequest, env, id, true);
  }

  return response;
}

async function readAllArtifactMetadata(env: Env): Promise<ArtifactMetadata[]> {
  const artifacts: ArtifactMetadata[] = [];
  let cursor: string | undefined;

  do {
    const options: R2ListOptions = cursor
      ? { cursor, prefix: "artifacts/" }
      : { prefix: "artifacts/" };

    const result = await env.ARTIFACTS.list(options);

    cursor = result.truncated ? result.cursor : undefined;

    artifacts.push(...(await readListedArtifactMetadata(env, result.objects)));
  } while (cursor);

  return artifacts;
}

async function readListedArtifactMetadata(
  env: Env,
  objects: R2Object[],
  observedEtags?: Map<string, string>,
): Promise<ArtifactMetadata[]> {
  const keys = objects.flatMap((object) =>
    object.key.endsWith("/metadata.json") ? [object.key] : [],
  );

  const results = Array.from({ length: keys.length }, (): ArtifactMetadata | null => null);
  let nextIndex = 0;

  const readNext = async (): Promise<void> => {
    while (nextIndex < keys.length) {
      const index = nextIndex;
      nextIndex += 1;
      const key = keys[index];

      if (!key) {
        continue;
      }

      const stored = await env.ARTIFACTS.get(key);

      if (!stored) {
        observedEtags?.delete(key);
        continue;
      }

      observedEtags?.set(key, stored.etag);

      const serialized = await stored.text();

      try {
        // SAFETY: Only the Worker writes this private metadata key using ArtifactMetadata.
        // normalizeMetadata supplies legacy defaults; malformed entries are caught below.
        const metadata = normalizeMetadata(JSON.parse(serialized) as ArtifactMetadata);

        if (!metadata.deletedAt) {
          results[index] = metadata;
        }
      } catch (error) {
        console.error(`Unable to read artifact metadata at ${key}.`, error);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(METADATA_READ_CONCURRENCY, keys.length) }, readNext),
  );

  return results.filter((metadata): metadata is ArtifactMetadata => metadata !== null);
}

type DashboardAuthSource = "dev" | "cookie" | "bearer";

type DashboardAuthResult =
  | {
      authorized: true;
      source: DashboardAuthSource;
      session?: SessionPayload;
      refreshedCookie?: string;
    }
  | { authorized: false; refreshedCookie?: undefined };

async function authorizeDashboard(
  request: Request,
  env: Env,
  hostname: string,
  options: { allowBearer?: boolean } = {},
): Promise<DashboardAuthResult> {
  if (options.allowBearer) {
    const bearer = extractBearerToken(request);

    if (bearer !== null) {
      const verified = await verifyBearerToken(env.ARTIFACTS, bearer, "admin");

      return verified ? { authorized: true, source: "bearer" } : { authorized: false };
    }
  }

  if (isLocalDevHostname(hostname) || devAdminHostnames(env).includes(hostname)) {
    return { authorized: true, source: "dev" };
  }

  const session = await readSessionCookie(request, env);

  if (session) {
    return {
      authorized: true,
      source: "cookie",
      session: session.session,
      ...(session.refreshedCookie ? { refreshedCookie: session.refreshedCookie } : {}),
    };
  }

  return { authorized: false };
}

function withRefreshedSessionCookie(response: Response, refreshedCookie?: string): Response {
  if (!refreshedCookie) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", refreshedCookie);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function getArtifact(request: Request, env: Env, id: string): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  const metadata = stored.metadata;
  const head = artifactHead(metadata);

  const payload: ArtifactDetail = {
    id: metadata.id,
    filename: metadata.filename,
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    expiresAt: metadata.expiresAt,
    sandbox: metadata.sandbox,
    review: metadata.review,
    reviewMode: metadata.reviewMode,
    size: metadata.size,
    revision: metadata.revision,
    contentSha256: metadata.contentSha256,
    ...sharingFields(metadata),
    attributes: metadata.attributes,
    version: head.version,
    versions: artifactVersionSummaries(metadata),
    manifest: head.manifest,
  };

  return json(payload);
}

async function publish(request: Request, env: Env): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  const upload = await readHtmlUpload(request, env);

  if ("error" in upload) {
    return json({ error: upload.error }, upload.status);
  }

  const parsedOptions = parsePublishOptions(upload.form);

  if ("error" in parsedOptions) {
    return json({ error: parsedOptions.error }, 400);
  }

  const settingsError = reviewSettingsError(
    parsedOptions.review,
    parsedOptions.reviewMode,
    parsedOptions.sandbox,
    true,
  );

  if (settingsError) return json({ error: settingsError }, 400);

  const now = new Date();
  const nowIso = now.toISOString();
  const sharing = sharingTransition(NEW_ARTIFACT_SHARING, parsedOptions.sharing, nowIso);

  if ("error" in sharing) return json({ error: sharing.error }, 400);

  const id = randomBase64Url(16);
  const token = randomBase64Url(32);
  const tokenHash = await sha256Hex(token);
  const encryptedToken = await encryptViewerToken(env, id, token);
  const contentSha256 = await sha256Hex(upload.html);

  const expiresAt =
    parsedOptions.ttlSeconds === null
      ? null
      : new Date(now.getTime() + parsedOptions.ttlSeconds * 1000).toISOString();

  const metadata: ArtifactMetadata = {
    id,
    filename: upload.displayFilename,
    tokenHash,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt,
    sandbox: parsedOptions.sandbox,
    review: parsedOptions.review,
    reviewMode: parsedOptions.reviewMode,
    ...sharing.sharing,
    size: upload.file.size,
    revision: 1,
    contentKey: htmlKey(id),
    contentSha256,
    versions: [
      {
        version: 1,
        contentKey: htmlKey(id),
        contentSha256,
        size: upload.file.size,
        createdAt: nowIso,
      },
    ],
    currentVersion: 1,
    attributes: mergeArtifactAttributes(undefined, parsedOptions.attributes),
    ...(encryptedToken ? { encryptedToken } : {}),
  };

  await env.ARTIFACTS.put(htmlKey(id), upload.html, {
    httpMetadata: {
      contentType: "text/html; charset=utf-8",
    },
  });

  try {
    await env.ARTIFACTS.put(metadataKey(id), JSON.stringify(metadata), {
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
      },
    });
  } catch (error) {
    await env.ARTIFACTS.delete(htmlKey(id)).catch((cleanupError) => {
      console.error("Failed to clean up artifact after metadata write failure.", cleanupError);
    });
    throw error;
  }

  await indexDashboardUpdate(env, metadata, undefined);

  const payload: PublishPayload = {
    id,
    url: `${publicOrigin(request, env)}/p/${id}/${token}`,
    expiresAt,
    sandbox: parsedOptions.sandbox,
    review: parsedOptions.review,
    reviewMode: parsedOptions.reviewMode,
    ...sharingFields(metadata),
    revision: metadata.revision,
    version: 1,
    contentSha256,
    attributes: metadata.attributes,
  };

  return json(payload, 201);
}

async function updateArtifactContent(request: Request, env: Env, id: string): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  const { metadata } = stored;

  if (metadata.expiresAt && Date.now() >= Date.parse(metadata.expiresAt)) {
    return json({ error: "Artifact has expired." }, 410);
  }

  if (artifactHead(metadata).manifest) {
    return json(
      {
        error:
          "This artifact uses a file manifest. Update it with the staged upload API; include --assets when updating an HTML bundle from another machine.",
      },
      400,
    );
  }

  const upload = await readHtmlUpload(request, env);

  if ("error" in upload) {
    return json({ error: upload.error }, upload.status);
  }

  const contentSha256 = await sha256Hex(upload.html);
  let attributes: ArtifactAttributes;
  let ttlSeconds: number | null | undefined;
  let review: boolean | undefined;
  let reviewMode: ReviewMode | undefined;
  let reissue: boolean;
  let sharingChange: SharingChange;
  let tagEdit: TagEdit | null;

  try {
    attributes = parseArtifactAttributes(upload.form, "ignore");
    tagEdit = parseFormTagEdit(upload.form, attributes);
    const ttlValue = upload.form.get("ttlSeconds");
    ttlSeconds = ttlValue === null ? undefined : parseUpdateTtl(ttlValue);
    review = parseOptionalReviewFormValue(upload.form.get("review"));
    reviewMode = parseOptionalReviewModeFormValue(upload.form.get("reviewMode"));
    reissue = parseReissueFormValue(upload.form.get("reissue"));
    sharingChange = parseSharingForm(upload.form);
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "Invalid artifact attributes." },
      400,
    );
  }

  const sharing = sharingTransition(metadata, sharingChange, new Date().toISOString());

  if ("error" in sharing) return json({ error: sharing.error }, 400);

  reissue ||= sharing.revokesLink;

  const reviewChangeResponse = reviewChangeError(metadata, review, reviewMode, reissue, true);

  if (reviewChangeResponse) return reviewChangeResponse;

  const merged = mergeAttributesWithTagEdit(metadata.attributes, attributes, tagEdit);

  if (!merged.ok) return json({ error: merged.error }, 400);

  const mergedAttributes = merged.attributes;
  const rotation = reissue ? await rotateViewerToken(env, id) : null;

  if (metadata.contentSha256 !== null && contentSha256 === metadata.contentSha256) {
    const isNoOp =
      upload.displayFilename === metadata.filename &&
      JSON.stringify(mergedAttributes) === JSON.stringify(metadata.attributes) &&
      ttlSeconds === undefined &&
      review === undefined &&
      reviewMode === undefined &&
      !sharing.changed &&
      rotation === null;

    if (isNoOp) {
      return json(updatePayload(metadata));
    }

    const updatedAt = new Date().toISOString();

    const nextMetadata: ArtifactMetadata = withViewerToken(
      {
        ...metadata,
        filename: upload.displayFilename,
        updatedAt,
        revision: metadata.revision + 1,
        attributes: mergedAttributes,
        expiresAt: updatedExpiration(metadata.expiresAt, ttlSeconds, updatedAt),
        review: review ?? metadata.review,
        reviewMode: reviewMode ?? metadata.reviewMode,
        ...sharing.sharing,
      },
      rotation,
    );

    if (!(await writeMetadataIfMatch(env, id, nextMetadata, stored.etag))) {
      return conflict();
    }

    await indexDashboardUpdate(env, nextMetadata, metadata);

    return json(updatePayload(nextMetadata, rotatedViewerUrl(request, env, id, rotation)));
  }

  const updatedAt = new Date().toISOString();
  const revision = metadata.revision + 1;
  const nextContentKey = versionedHtmlKey(id, revision);

  const nextVersion: ArtifactVersion = {
    version: lastArtifactVersion(metadata.versions).version + 1,
    contentKey: nextContentKey,
    contentSha256,
    size: upload.file.size,
    createdAt: updatedAt,
  };

  const nextMetadata: ArtifactMetadata = withViewerToken(
    {
      ...metadata,
      filename: upload.displayFilename,
      updatedAt,
      size: upload.file.size,
      revision,
      contentKey: nextContentKey,
      contentSha256,
      versions: appendArtifactVersion(metadata.versions, nextVersion),
      currentVersion: nextVersion.version,
      attributes: mergedAttributes,
      expiresAt: updatedExpiration(metadata.expiresAt, ttlSeconds, updatedAt),
      review: review ?? metadata.review,
      reviewMode: reviewMode ?? metadata.reviewMode,
      ...sharing.sharing,
    },
    rotation,
  );

  await env.ARTIFACTS.put(nextContentKey, upload.html, {
    httpMetadata: {
      contentType: "text/html; charset=utf-8",
    },
  });

  try {
    const written = await writeMetadataIfMatch(env, id, nextMetadata, stored.etag);

    if (!written) {
      await env.ARTIFACTS.delete(nextContentKey).catch((cleanupError) => {
        console.error("Failed to clean up conflicted artifact content.", cleanupError);
      });

      return conflict();
    }
  } catch (error) {
    await env.ARTIFACTS.delete(nextContentKey).catch((cleanupError) => {
      console.error("Failed to clean up uncommitted artifact content.", cleanupError);
    });
    throw error;
  }

  await indexDashboardUpdate(env, nextMetadata, metadata);

  return json(updatePayload(nextMetadata, rotatedViewerUrl(request, env, id, rotation)));
}

async function updateArtifactMetadata(
  request: Request,
  env: Env,
  id: string,
  skipAuth = false,
): Promise<Response> {
  if (!skipAuth && !(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  if (stored.metadata.expiresAt && Date.now() >= Date.parse(stored.metadata.expiresAt)) {
    return json({ error: "Artifact has expired." }, 410);
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Metadata update body must be valid JSON." }, 400);
  }

  if (!isPlainObject(body)) {
    return json({ error: "Metadata update body must be a JSON object." }, 400);
  }

  const keys = Object.keys(body);

  if (keys.length === 0 || keys.some((key) => !METADATA_UPDATE_KEYS.includes(key))) {
    return json(
      {
        error: `Metadata update body may contain only ${METADATA_UPDATE_KEYS.join(", ")}.`,
      },
      400,
    );
  }

  let ttlSeconds: number | null | undefined;
  let review: boolean | undefined;
  let reviewMode: ReviewMode | undefined;
  let reissue: boolean;
  let sharingChange: SharingChange;
  let tagEdit: TagEdit | null;

  try {
    ttlSeconds = Object.hasOwn(body, "ttlSeconds") ? parseUpdateTtl(body.ttlSeconds) : undefined;
    review = Object.hasOwn(body, "review") ? parseReviewBoolean(body.review) : undefined;
    reviewMode = Object.hasOwn(body, "reviewMode") ? parseReviewMode(body.reviewMode) : undefined;
    reissue = Object.hasOwn(body, "reissue") ? parseReissueBoolean(body.reissue) : false;
    sharingChange = parseSharingJson(body);
    tagEdit = parseTagEdit(body);
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "Invalid metadata update." },
      400,
    );
  }

  const { metadata } = stored;
  const entry = artifactHead(metadata);

  if (review === true && isMediaKind(contentKind(entrypointFile(entry)?.contentType ?? ""))) {
    return json({ error: MEDIA_REVIEW_ERROR }, 400);
  }

  const updatedAt = new Date().toISOString();
  const sharing = sharingTransition(metadata, sharingChange, updatedAt);

  if ("error" in sharing) return json({ error: sharing.error }, 400);

  reissue ||= sharing.revokesLink;

  // Unchanged review settings are not re-checked: a rollback can leave shared review on a head
  // that no longer supports it, and that must not block tag or TTL edits.
  const reviewChangeResponse =
    review === undefined && reviewMode === undefined
      ? null
      : reviewChangeError(metadata, review, reviewMode, reissue, isDocumentEntry(entry));

  if (reviewChangeResponse) return reviewChangeResponse;

  const nextTags = tagEdit ? applyTagEdit(metadata.attributes.tags ?? [], tagEdit) : null;

  if (nextTags && !nextTags.ok) {
    return json({ error: nextTags.error }, 400);
  }

  const attributes = nextTags
    ? mergeArtifactAttributes(metadata.attributes, { tags: nextTags.tags })
    : metadata.attributes;

  const onlyTags = keys.every((key) => key === "tags" || key === "addTags" || key === "removeTags");

  if (onlyTags && JSON.stringify(attributes) === JSON.stringify(metadata.attributes)) {
    return json(updatePayload(metadata));
  }

  const rotation = reissue ? await rotateViewerToken(env, id) : null;

  const nextMetadata: ArtifactMetadata = withViewerToken(
    {
      ...metadata,
      updatedAt,
      revision: metadata.revision + 1,
      expiresAt: updatedExpiration(metadata.expiresAt, ttlSeconds, updatedAt),
      review: review ?? metadata.review,
      reviewMode: reviewMode ?? metadata.reviewMode,
      ...sharing.sharing,
      attributes,
    },
    rotation,
  );

  if (!(await writeMetadataIfMatch(env, id, nextMetadata, stored.etag))) {
    return conflict();
  }

  await indexDashboardUpdate(env, nextMetadata, metadata);

  return json(updatePayload(nextMetadata, rotatedViewerUrl(request, env, id, rotation)));
}

// The CLI checks this before sending owner-only or archived content, so a Worker that predates
// those options never receives (and serves) content it would leave open to link holders.
async function capabilities(request: Request, env: Env): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  return json({ visibility: true, shareTtl: true, archive: true });
}

async function listArtifacts(request: Request, env: Env): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  const artifacts: ListedArtifact[] = (await readAllArtifactMetadata(env)).map((artifact) => ({
    id: artifact.id,
    filename: artifact.filename,
    createdAt: artifact.createdAt,
    expiresAt: artifact.expiresAt,
    sandbox: artifact.sandbox,
    review: artifact.review,
    reviewMode: artifact.reviewMode,
    size: artifact.size,
    revision: artifact.revision,
    contentSha256: artifact.contentSha256,
    ...sharingFields(artifact),
    attributes: artifact.attributes,
  }));

  artifacts.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  return json({ artifacts });
}

async function reissueArtifact(
  request: Request,
  env: Env,
  id: string,
  skipAuth = false,
): Promise<Response> {
  if (!skipAuth && !(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  const { metadata } = stored;

  if (metadata.expiresAt && Date.now() >= Date.parse(metadata.expiresAt)) {
    return json({ error: "Artifact has expired." }, 410);
  }

  const token = randomBase64Url(32);
  const tokenHash = await sha256Hex(token);
  const encryptedToken = await encryptViewerToken(env, id, token);
  const { encryptedToken: _previousEncryptedToken, ...metadataWithoutEncryptedToken } = metadata;

  const nextMetadata: ArtifactMetadata = {
    ...metadataWithoutEncryptedToken,
    tokenHash,
    revision: metadata.revision + 1,
    updatedAt: new Date().toISOString(),
    ...(encryptedToken ? { encryptedToken } : {}),
  };

  if (!(await writeMetadataIfMatch(env, id, nextMetadata, stored.etag))) {
    return conflict();
  }

  await indexDashboardUpdate(env, nextMetadata, metadata);

  const payload: ReissuePayload = {
    id,
    url: `${publicOrigin(request, env)}/p/${id}/${token}`,
    expiresAt: metadata.expiresAt,
    sandbox: metadata.sandbox,
    revision: nextMetadata.revision,
  };

  return json(payload);
}

async function rollbackArtifact(
  request: Request,
  env: Env,
  id: string,
  expectedTokenHash?: string,
  skipAuth = false,
): Promise<Response> {
  if (!skipAuth && !(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  const { metadata } = stored;

  if (expectedTokenHash && !constantTimeEqual(expectedTokenHash, metadata.tokenHash)) {
    return notFound();
  }

  if (metadata.expiresAt && Date.now() >= Date.parse(metadata.expiresAt)) {
    return json({ error: "Artifact has expired." }, 410);
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Rollback body must be valid JSON." }, 400);
  }

  if (!isPlainObject(body) || !Object.hasOwn(body, "version") || Object.keys(body).length !== 1) {
    return json({ error: "Rollback body must contain only version." }, 400);
  }

  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the untrusted rollback request before using its version.
    typeof body.version !== "number" ||
    !Number.isSafeInteger(body.version) ||
    body.version <= 0
  ) {
    return json({ error: "Rollback version must be a positive integer." }, 400);
  }

  const target = metadata.versions.find((entry) => entry.version === body.version);

  if (!target) {
    return json({ error: `Version ${body.version} is not available for this artifact.` }, 400);
  }

  if (target.version === metadata.currentVersion) {
    return json(updatePayload(metadata));
  }

  const updatedAt = new Date().toISOString();

  const targetIsMedia = isMediaKind(
    contentKind(entrypointFile(target)?.contentType ?? "text/html"),
  );

  const nextMetadata: ArtifactMetadata = {
    ...metadata,
    updatedAt,
    size: target.size,
    revision: metadata.revision + 1,
    contentKey: target.contentKey,
    contentSha256: target.contentSha256,
    currentVersion: target.version,
    filename: target.filename ?? metadata.filename,
    ...(targetIsMedia ? { review: false, reviewMode: "owner" as const } : {}),
  };

  if (!(await writeMetadataIfMatch(env, id, nextMetadata, stored.etag))) {
    return conflict();
  }

  await indexDashboardUpdate(env, nextMetadata, metadata);

  return json(updatePayload(nextMetadata));
}

async function readWatchLease(
  env: Env,
  id: string,
): Promise<{ watchLeaseUntil: string | null; updatedAt: string | null; etag: string | null }> {
  const stored = await env.ARTIFACTS.get(watchLeaseKey(id));

  if (!stored) return { watchLeaseUntil: null, updatedAt: null, etag: null };

  const serialized = await stored.text();

  try {
    const parsed: unknown = JSON.parse(serialized);

    if (
      isPlainObject(parsed) &&
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate stored watch lease fields.
      (typeof parsed.watchLeaseUntil === "string" || parsed.watchLeaseUntil === null)
    ) {
      return {
        watchLeaseUntil: parsed.watchLeaseUntil,
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Optional timestamp field.
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
        etag: stored.etag,
      };
    }
  } catch (error) {
    console.error(`Unable to parse watch lease for ${id}.`, error);
  }

  return { watchLeaseUntil: null, updatedAt: null, etag: stored.etag };
}

async function updateWatchLease(request: Request, env: Env, id: string): Promise<Response> {
  if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized." }, 401);

  if (!isValidId(id)) return notFound();

  let watchLeaseUntil: string | null = null;

  if (request.method === "POST") {
    const body = await request.text();
    let options: unknown;

    try {
      options = body ? JSON.parse(body) : {};
    } catch {
      return json({ error: "Watch lease body must be valid JSON." }, 400);
    }

    if (!isPlainObject(options)) {
      return json({ error: "Watch lease body must be a JSON object." }, 400);
    }

    const ttlSeconds = Object.hasOwn(options, "ttlSeconds") ? options.ttlSeconds : 90;

    if (
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the untrusted lease TTL.
      typeof ttlSeconds !== "number" ||
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < 15 ||
      ttlSeconds > 300
    ) {
      return json({ error: "Watch lease TTL must be an integer between 15 and 300 seconds." }, 400);
    }

    watchLeaseUntil = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) return notFound();

  if (stored.metadata.expiresAt && Date.now() >= Date.parse(stored.metadata.expiresAt)) {
    return json({ error: "Artifact has expired." }, 410);
  }

  const updatedAt = new Date().toISOString();

  if (watchLeaseUntil === null) {
    await env.ARTIFACTS.delete(watchLeaseKey(id));
  } else {
    await env.ARTIFACTS.put(watchLeaseKey(id), JSON.stringify({ watchLeaseUntil, updatedAt }), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
  }

  await updateDashboardIndexWatchLease(env.ARTIFACTS, id, watchLeaseUntil, updatedAt).catch(
    (error) => invalidateDashboardIndex(env, error),
  );

  return json({ id, watchLeaseUntil });
}

async function artifactVersion(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
): Promise<Response> {
  const metadata = await readCapabilityMetadata(request, env, hostname, id, token, null);

  if (metadata === "owner-only") return json({ error: "Unauthorized." }, 401);

  if (!metadata) {
    return notFound();
  }

  const lease = isDocumentEntry(artifactHead(metadata))
    ? (await readWatchLease(env, id)).watchLeaseUntil
    : null;

  const payload: VersionPayload = {
    id: metadata.id,
    updatedAt: metadata.updatedAt,
    size: metadata.size,
    revision: metadata.revision,
    version: artifactHead(metadata).version,
    contentSha256: metadata.contentSha256,
    watchLeaseUntil: lease,
    ownerOnly: isOwnerOnly(metadata),
  };

  return json(payload);
}

async function artifactVersions(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
): Promise<Response> {
  const metadata = await readCapabilityMetadata(request, env, hostname, id, token, null);

  if (metadata === "owner-only") return json({ error: "Unauthorized." }, 401);

  if (!metadata) {
    return notFound();
  }

  return json({
    id: metadata.id,
    version: artifactHead(metadata).version,
    versions: artifactVersionSummaries(metadata),
  });
}

function isPublicReviewRequest(request: Request, pathname: string): boolean {
  if (request.method === "GET") {
    return /^\/api\/artifacts\/[^/]+\/review\/[^/]+$/.test(pathname);
  }

  if (request.method === "POST") {
    return /^\/api\/artifacts\/[^/]+\/review\/[^/]+\/comments(?:\/[^/]+\/replies)?$/.test(pathname);
  }

  if (request.method === "PATCH" || request.method === "DELETE") {
    return /^\/api\/artifacts\/[^/]+\/review\/[^/]+\/comments\/[^/]+(?:\/replies\/[^/]+)?$/.test(
      pathname,
    );
  }

  return (
    request.method === "PUT" &&
    /^\/api\/artifacts\/[^/]+\/review\/[^/]+\/decisions\/[^/]+$/.test(pathname)
  );
}

async function routeReviewRequest(
  request: Request,
  env: Env,
  url: URL,
  hostname: string,
): Promise<Response | null> {
  const publisherMatch =
    /^\/api\/artifacts\/([^/]+)\/review(?:\/(resolve|reply)|\/comments\/([^/]+))?$/.exec(
      url.pathname,
    );

  const publisherAction = publisherMatch
    ? publisherReviewAction(request.method, publisherMatch[2], publisherMatch[3])
    : null;

  if (publisherMatch && publisherAction) {
    if (!(await isAuthorized(request, env))) {
      return json({ error: "Unauthorized." }, 401);
    }

    const id = decodePathSegment(publisherMatch[1]);
    const commentId = publisherMatch[3] ? decodePathSegment(publisherMatch[3]) : null;

    if (!id || !isValidId(id) || (publisherMatch[3] && !commentId)) return reviewNotFound();
    const stored = await readStoredMetadata(env, id);

    if (!stored || stored.metadata.deletedAt) {
      return reviewNotFound();
    }

    if (!isDocumentEntry(artifactHead(stored.metadata))) {
      return json({ error: "Review is only supported for HTML/Markdown documents." }, 400);
    }

    const artifact = reviewArtifact(env, stored.metadata);

    if (publisherAction === "get") return getPublisherReview(env, artifact);

    if (publisherAction === "resolve") return resolvePublisherComments(request, env, artifact);

    if (publisherAction === "reply") return replyAsPublisher(request, env, artifact);

    return deletePublisherComment(env, artifact, commentId ?? "");
  }

  const viewerMatch =
    /^\/api\/artifacts\/([^/]+)\/review\/([^/]+)(?:\/(comments|decisions)(?:\/([^/]+)(?:\/(replies)(?:\/([^/]+))?)?)?)?$/.exec(
      url.pathname,
    );

  if (!viewerMatch) return null;

  if (hostname === "api.page-bin.com") return misdirected();

  const id = decodePathSegment(viewerMatch[1]);
  const token = decodePathSegment(viewerMatch[2]);
  const itemId = viewerMatch[4] ? decodePathSegment(viewerMatch[4]) : null;
  const replyId = viewerMatch[6] ? decodePathSegment(viewerMatch[6]) : null;

  if (!id || !token || (viewerMatch[4] && !itemId) || (viewerMatch[6] && !replyId)) {
    return reviewNotFound();
  }

  const metadata = await readCapabilityMetadata(request, env, hostname, id, token, null);

  if (metadata === "owner-only") return json({ error: "Unauthorized." }, 401);

  if (
    !metadata ||
    !metadata.review ||
    metadata.sandbox !== "standard" ||
    !isDocumentEntry(artifactHead(metadata))
  )
    return reviewNotFound();

  const artifact = reviewArtifact(env, metadata);
  const route = viewerMatch[3];
  const replies = viewerMatch[5] === "replies";

  if (request.method === "GET" && !route) {
    return getViewerReview(request, env, artifact);
  }

  if (route === "comments" && itemId && replies) {
    if (request.method === "POST" && !replyId) {
      return createViewerReply(request, env, artifact, itemId);
    }

    if (request.method === "PATCH" && replyId) {
      return patchViewerReply(request, env, artifact, itemId, replyId);
    }

    if (request.method === "DELETE" && replyId) {
      return deleteViewerReply(request, env, artifact, itemId, replyId);
    }

    return reviewNotFound();
  }

  if (replies) return reviewNotFound();

  if (request.method === "POST" && route === "comments" && !itemId) {
    return createViewerComment(request, env, artifact);
  }

  if (request.method === "PATCH" && route === "comments" && itemId) {
    return patchViewerComment(request, env, artifact, itemId);
  }

  if (request.method === "DELETE" && route === "comments" && itemId) {
    return deleteViewerComment(request, env, artifact, itemId);
  }

  if (request.method === "PUT" && route === "decisions" && itemId) {
    return putViewerDecision(request, env, artifact, itemId);
  }

  return reviewNotFound();
}

type PublisherReviewAction = "get" | "resolve" | "reply" | "delete";

function publisherReviewAction(
  method: string,
  action: string | undefined,
  commentId: string | undefined,
): PublisherReviewAction | null {
  if (commentId) return method === "DELETE" ? "delete" : null;

  if (action === "resolve" || action === "reply") return method === "POST" ? action : null;

  return method === "GET" ? "get" : null;
}

function reviewArtifact(env: Env, metadata: ArtifactMetadata): ReviewArtifact {
  return {
    id: metadata.id,
    filename: metadata.filename,
    title: metadata.attributes.title ?? metadata.filename,
    version: artifactHead(metadata).version,
    versions: metadata.versions.map((version) => version.version),
    mode: metadata.reviewMode,
    isLive: async () => {
      const stored = await readStoredMetadata(env, metadata.id);

      return Boolean(
        stored &&
        !stored.metadata.deletedAt &&
        (!stored.metadata.expiresAt || Date.now() < Date.parse(stored.metadata.expiresAt)),
      );
    },
    isDeleted: async () => {
      const stored = await readStoredMetadata(env, metadata.id);

      return !stored || Boolean(stored.metadata.deletedAt);
    },
  };
}

function isPublicCitationRequest(request: Request, pathname: string): boolean {
  return request.method === "GET" && /^\/api\/artifacts\/[^/]+\/citations\/[^/]+$/.test(pathname);
}

function isPdfEntry(entry: ArtifactVersion): boolean {
  return contentKind(entrypointFile(entry)?.contentType ?? "") === "pdf";
}

function citationArtifact(env: Env, metadata: ArtifactMetadata): CitationArtifact {
  return {
    id: metadata.id,
    filename: metadata.filename,
    title: metadata.attributes.title ?? metadata.filename,
    version: artifactHead(metadata).version,
    versions: metadata.versions.map((version) => version.version),
    isLive: async () => {
      const stored = await readStoredMetadata(env, metadata.id);

      return Boolean(
        stored &&
        !stored.metadata.deletedAt &&
        (!stored.metadata.expiresAt || Date.now() < Date.parse(stored.metadata.expiresAt)),
      );
    },
    isDeleted: async () => {
      const stored = await readStoredMetadata(env, metadata.id);

      return !stored || Boolean(stored.metadata.deletedAt);
    },
  };
}

async function routeCitationRequest(
  request: Request,
  env: Env,
  url: URL,
  hostname: string,
): Promise<Response | null> {
  const collectionMatch = /^\/api\/artifacts\/([^/]+)\/citations$/.exec(url.pathname);

  if (collectionMatch && (request.method === "GET" || request.method === "POST")) {
    if (!(await isAuthorized(request, env))) {
      return json({ error: "Unauthorized." }, 401);
    }

    const id = decodePathSegment(collectionMatch[1]);

    if (!id || !isValidId(id)) return citationNotFound();

    const stored = await readStoredMetadata(env, id);

    if (!stored || stored.metadata.deletedAt) return citationNotFound();

    if (!isPdfEntry(artifactHead(stored.metadata))) {
      return json({ error: "Citations are only supported for PDF artifacts." }, 400);
    }

    const artifact = citationArtifact(env, stored.metadata);

    if (request.method === "GET") return getPublisherCitations(env, artifact);

    return createPublisherCitations(request, env, artifact);
  }

  const itemMatch = /^\/api\/artifacts\/([^/]+)\/citations\/([^/]+)$/.exec(url.pathname);

  if (!itemMatch) return null;

  if (request.method === "DELETE") {
    if (!(await isAuthorized(request, env))) {
      return json({ error: "Unauthorized." }, 401);
    }

    const id = decodePathSegment(itemMatch[1]);
    const citeId = decodePathSegment(itemMatch[2]);

    if (!id || !isValidId(id) || !citeId) return citationNotFound();

    const stored = await readStoredMetadata(env, id);

    if (!stored || stored.metadata.deletedAt) return citationNotFound();

    if (!isPdfEntry(artifactHead(stored.metadata))) {
      return json({ error: "Citations are only supported for PDF artifacts." }, 400);
    }

    return deletePublisherCitation(env, citationArtifact(env, stored.metadata), citeId);
  }

  if (request.method === "GET") {
    if (hostname === "api.page-bin.com") return misdirected();

    const id = decodePathSegment(itemMatch[1]);
    const token = decodePathSegment(itemMatch[2]);

    if (!id || !token) return citationNotFound();

    const metadata = await readCapabilityMetadata(request, env, hostname, id, token, null);

    if (metadata === "owner-only") return json({ error: "Unauthorized." }, 401);

    if (!metadata || !metadata.versions.some(isPdfEntry)) return citationNotFound();

    return getViewerCitations(request, env, citationArtifact(env, metadata));
  }

  return null;
}

function decodePathSegment(value: string | undefined): string | null {
  if (!value) return null;

  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

async function cleanupExpiredArtifacts(env: Env): Promise<void> {
  let cursor: string | undefined;

  do {
    const options: R2ListOptions = cursor
      ? { cursor, prefix: "artifacts/" }
      : { prefix: "artifacts/" };

    const result = await env.ARTIFACTS.list(options);

    cursor = result.truncated ? result.cursor : undefined;

    for (const object of result.objects) {
      try {
        if (object.key.endsWith("/metadata.json")) {
          await cleanupExpiredArtifact(env, object.key);
        } else if (isReviewObjectKey(object.key)) {
          await cleanupRetiredReview(env, object.key);
        } else if (isCitationObjectKey(object.key)) {
          await cleanupRetiredCitations(env, object.key);
        } else if (isArtifactContentKey(object.key)) {
          await cleanupOrphanedContent(env, object);
        }
      } catch (error) {
        console.error("Failed to clean up artifact storage.", object.key, error);
      }
    }
  } while (cursor);

  await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY).catch((error) => {
    console.error("Failed to invalidate dashboard index during scheduled cleanup.", error);
  });
}

async function cleanupRetiredReview(env: Env, key: string): Promise<void> {
  const id = key.split("/").at(-2);

  if (!id || reviewObjectKey(id) !== key) return;

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) await env.ARTIFACTS.delete(key);
}

async function cleanupRetiredCitations(env: Env, key: string): Promise<void> {
  const id = key.split("/").at(-2);

  if (!id || citationObjectKey(id) !== key) return;

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) await env.ARTIFACTS.delete(key);
}

async function cleanupExpiredArtifact(env: Env, key: string): Promise<void> {
  const id = key.split("/").at(-2);

  if (!id) {
    return;
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored) {
    return;
  }

  const { metadata } = stored;

  if (!metadata.deletedAt && (!metadata.expiresAt || Date.now() < Date.parse(metadata.expiresAt))) {
    return;
  }

  if (!metadata.deletedAt) {
    const tombstone = tombstoneMetadata(metadata);

    if (!(await writeMetadataIfMatch(env, metadata.id, tombstone, stored.etag))) {
      return;
    }
  }

  await removeDashboardIndexEntry(env.ARTIFACTS, id).catch((error) =>
    invalidateDashboardIndex(env, error),
  );
  await deleteArtifactContent(env, metadata.id);
  await env.ARTIFACTS.delete(metadataKey(metadata.id));
}

async function cleanupOrphanedContent(env: Env, object: R2Object): Promise<void> {
  if (Date.now() - object.uploaded.getTime() < ORPHAN_CONTENT_GRACE_MS) {
    return;
  }

  const id = object.key.split("/")[1];

  if (!id) {
    return;
  }

  const stored = await readStoredMetadata(env, id);

  const referencedKeys = new Set(
    stored?.metadata.versions.flatMap((version) => [
      version.contentKey,
      ...(version.manifest?.files.map((f) => f.objectKey) ?? []),
    ]) ?? [],
  );

  if (stored) {
    referencedKeys.add(stored.metadata.contentKey);
  }

  if (referencedKeys.has(object.key)) {
    return;
  }

  await env.ARTIFACTS.delete(object.key);
}

async function deleteArtifact(
  request: Request,
  env: Env,
  id: string,
  skipAuth = false,
): Promise<Response> {
  if (!skipAuth && !(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized." }, 401);
  }

  if (!isValidId(id)) {
    return notFound();
  }

  const stored = await readStoredMetadata(env, id);

  if (!stored || stored.metadata.deletedAt) {
    return notFound();
  }

  const tombstone = tombstoneMetadata(stored.metadata);

  if (!(await writeMetadataIfMatch(env, id, tombstone, stored.etag))) {
    return conflict();
  }

  await removeDashboardIndexEntry(env.ARTIFACTS, id).catch((error) =>
    invalidateDashboardIndex(env, error),
  );
  await deleteArtifactContent(env, id);
  await env.ARTIFACTS.delete(metadataKey(id));

  return json({ id, deleted: true });
}

function serveDashboard(): Response {
  return text(dashboardHtml(), 200, {
    "Content-Security-Policy":
      "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Content-Type": "text/html; charset=utf-8",
  });
}

async function servePagebinLogo(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return siteNotFound();

  const asset = await env.ASSETS.fetch(new Request(new URL("/icons/pagebin.svg", request.url)));

  if (!asset.ok) {
    await asset.body?.cancel();

    if (asset.status === 404) {
      return siteNotFound();
    }

    return text("Asset temporarily unavailable\n", asset.status >= 500 ? asset.status : 502);
  }

  return new Response(asset.body, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Review needs the frame script, which only standard HTML documents receive.
function reviewViewerConfig(
  metadata: ArtifactMetadata,
  entry: ArtifactVersion,
  token: string,
  frameCredential: string,
  frameOrigin: string | null,
): ReviewViewerConfig | null {
  if (!metadata.review || metadata.sandbox !== "standard" || !isDocumentEntry(entry)) return null;

  return {
    id: metadata.id,
    token,
    title: metadata.attributes.title ?? metadata.filename,
    filename: metadata.filename,
    version: entry.version,
    framePath: framePath(metadata.id, frameCredential, entry),
    frameOrigin,
    mode: metadata.reviewMode,
  };
}

async function serveViewer(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
): Promise<Response> {
  const metadata = await readAuthorizedMetadata(env, id, token);

  if (!metadata) return siteNotFound();

  const ownerOnly = isOwnerOnly(metadata);
  const ownerAuth = await authorizeDashboard(request, env, hostname);

  if (ownerOnly && !ownerAuth.authorized) {
    return ownerLoginRedirect(request, env, hostname);
  }

  return serveArtifactViewer(request, env, hostname, metadata, artifactHead(metadata), token, {
    pinned: false,
    ownerAuth,
    ownerOnly,
  });
}

async function servePinnedViewer(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
  versionValue: string,
): Promise<Response> {
  const version = parseArtifactVersionNumber(versionValue);

  if (version === null) return siteNotFound();

  const metadata = await readAuthorizedMetadata(env, id, token);
  const entry = metadata?.versions.find((candidate) => candidate.version === version);

  if (!metadata || !entry) return siteNotFound();

  const ownerOnly = isOwnerOnly(metadata);
  const ownerAuth = await authorizeDashboard(request, env, hostname);

  if (ownerOnly && !ownerAuth.authorized) {
    return ownerLoginRedirect(request, env, hostname);
  }

  return serveArtifactViewer(request, env, hostname, metadata, entry, token, {
    pinned: true,
    ownerAuth,
    ownerOnly,
  });
}

interface ViewerAccess {
  pinned: boolean;
  ownerAuth: DashboardAuthResult;
  // Evaluated once by the caller, before its owner check, so a share expiring mid-request cannot
  // split the access decision.
  ownerOnly: boolean;
}

async function serveArtifactViewer(
  request: Request,
  env: Env,
  hostname: string,
  metadata: ArtifactMetadata,
  entry: ArtifactVersion,
  token: string,
  { pinned, ownerAuth, ownerOnly }: ViewerAccess,
): Promise<Response> {
  const { id } = metadata;
  const file = entrypointFile(entry);
  const kind = contentKind(file?.contentType ?? "text/html");
  const filename = entry.filename ?? metadata.filename;
  const title = metadata.attributes.title ?? filename;
  const rawBase = `/raw/${encodeURIComponent(id)}/${encodeURIComponent(token)}`;

  const rawPath = entry.manifest
    ? manifestRawPath(id, token, entry)
    : pinned
      ? `${rawBase}/v/${entry.version}`
      : rawBase;

  const downloadPath = rawPath.replace(/^\/raw\//, "/download/");

  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    Link: `<${new URL(request.url).origin}/robots.txt>; rel="robots"`,
  };

  if (file && isMediaKind(kind)) {
    return withRefreshedSessionCookie(
      text(
        renderMediaViewerHtml({
          id,
          token,
          title,
          filename,
          kind,
          contentType: file.contentType,
          size: file.size,
          revision: metadata.revision,
          ownerOnly,
          rawPath,
          downloadPath,
        }),
        200,
        { ...headers, "Content-Security-Policy": viewerCsp(null) },
      ),
      ownerAuth.refreshedCookie,
    );
  }

  const isOwner = ownerAuth.authorized;
  const frameOrigin = kind === "document" ? await documentFrameOrigin(env, metadata) : null;
  const ownerOnlyDocument = kind === "document" && ownerOnly;
  let frameCredential = token;
  let grantExpiresAt: number | null = null;
  let frameRawPath = rawPath;

  if (ownerOnlyDocument) {
    if (!ownerAuth.authorized) return siteNotFound();

    const minted = await mintFrameGrant(
      env,
      frameGrantBinding(metadata, entry, metadata.sandbox === "strict" ? "raw" : "frame"),
      allowsEphemeralFrameKey(hostname, env),
    );

    if (minted === null) {
      return text("Owner-only documents need PAGEBIN_SESSION_SECRET to load.\n", 503, {
        "Content-Type": "text/plain; charset=utf-8",
      });
    }

    frameCredential = minted.grant;
    grantExpiresAt = minted.expiresAt;

    if (metadata.sandbox === "strict") frameRawPath = pinnedRawPath(id, minted.grant, entry);
  }

  const isFileFallback = file !== undefined && kind === "file";

  const contentHtml = isFileFallback
    ? renderFileDownloadContent({
        filename,
        title,
        contentType: file.contentType,
        size: file.size,
        downloadPath,
      })
    : viewerFrame(id, frameCredential, metadata, entry, frameRawPath, frameOrigin);

  const watchLeaseUntil =
    kind === "document" ? (await readWatchLease(env, id)).watchLeaseUntil : null;

  const isLive =
    kind === "document" && Boolean(watchLeaseUntil && Date.parse(watchLeaseUntil) > Date.now());

  const isPdf = kind === "pdf";
  const viewerBasePath = `/p/${encodeURIComponent(id)}/${encodeURIComponent(token)}`;

  const pdfCitations: PdfCitationsViewerConfig | null = isPdf
    ? {
        id,
        token,
        version: entry.version,
        basePath: pinned ? `${viewerBasePath}/v/${entry.version}` : viewerBasePath,
        apiPath: `/api/artifacts/${encodeURIComponent(id)}/citations/${encodeURIComponent(token)}`,
      }
    : null;

  return withRefreshedSessionCookie(
    text(
      renderDocumentViewerHtml({
        id,
        token,
        title,
        filename,
        agent: metadata.attributes.agent,
        version: entry.version,
        versions: artifactVersionSummaries(metadata),
        pinnedVersion: pinned ? entry.version : null,
        revision: metadata.revision,
        isLive,
        allowLive: kind === "document",
        isOwner,
        ownerOnly,
        grantExpiresAt,
        review: reviewViewerConfig(metadata, entry, token, frameCredential, frameOrigin),
        pdfCitations,
        contentHtml,
        isFileFallback,
      }),
      200,
      { ...headers, "Content-Security-Policy": viewerCsp(frameOrigin) },
    ),
    ownerAuth.refreshedCookie,
  );
}

async function serveRaw(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
): Promise<Response> {
  const metadata = await readCapabilityMetadata(request, env, hostname, id, token, null);

  if (!metadata || metadata === "owner-only") {
    return siteNotFound();
  }

  let object = await env.ARTIFACTS.get(metadata.contentKey);

  if (!object) {
    const currentMetadata = await readAuthorizedMetadata(env, id, token);

    if (!currentMetadata || currentMetadata.contentKey === metadata.contentKey) {
      return siteNotFound();
    }

    object = await env.ARTIFACTS.get(currentMetadata.contentKey);

    if (!object) {
      return siteNotFound();
    }
  }

  return new Response(object.body, {
    status: 200,
    headers: secureHeaders({
      "Content-Security-Policy": rawSandboxCsp(metadata.sandbox),
      "Content-Type": "text/html; charset=utf-8",
    }),
  });
}

async function servePinnedRaw(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  token: string,
  versionValue: string,
): Promise<Response> {
  const version = parseArtifactVersionNumber(versionValue);

  if (version === null) return siteNotFound();

  const metadata = await readCapabilityMetadata(request, env, hostname, id, token, version);

  if (!metadata || metadata === "owner-only") return siteNotFound();

  const entry = metadata.versions.find((candidate) => candidate.version === version);

  if (!entry) {
    return siteNotFound();
  }

  const object = await env.ARTIFACTS.get(entry.contentKey);

  if (!object) {
    return siteNotFound();
  }

  return new Response(object.body, {
    status: 200,
    headers: secureHeaders({
      "Content-Security-Policy": rawSandboxCsp(metadata.sandbox),
      "Content-Type": "text/html; charset=utf-8",
    }),
  });
}

async function readAuthorizedMetadata(
  env: Env,
  id: string,
  token: string,
): Promise<ArtifactMetadata | null> {
  if (!isValidId(id) || !token) {
    return null;
  }

  const object = await env.ARTIFACTS.get(metadataKey(id));

  if (!object) {
    return null;
  }

  // SAFETY: This private R2 metadata key is written by the Worker using ArtifactMetadata;
  // normalizeMetadata reconciles legacy fields before consumers use them.
  const metadata = normalizeMetadata(JSON.parse(await object.text()) as ArtifactMetadata);

  if (metadata.deletedAt || (metadata.expiresAt && Date.now() >= Date.parse(metadata.expiresAt))) {
    return null;
  }

  const tokenHash = await sha256Hex(token);

  if (!constantTimeEqual(tokenHash, metadata.tokenHash)) {
    return null;
  }

  return metadata;
}

function isOwnerOnly(sharing: ArtifactSharing, now = Date.now()): boolean {
  return (
    sharing.visibility === "owner" ||
    (sharing.shareExpiresAt !== null && now >= Date.parse(sharing.shareExpiresAt))
  );
}

function sharingFields(sharing: ArtifactSharing): ArtifactSharing {
  return {
    visibility: sharing.visibility,
    shareExpiresAt: sharing.shareExpiresAt,
    archived: sharing.archived,
  };
}

function allowsEphemeralFrameKey(hostname: string, env: Env): boolean {
  return isLocalDevHostname(hostname) || devAdminHostnames(env).includes(hostname);
}

// Owner access on capability routes: a publish token (so verify works), an admin API key, a
// dashboard session, or a local dev host.
async function isOwnerRequest(request: Request, env: Env, hostname: string): Promise<boolean> {
  if (await isAuthorized(request, env)) return true;

  return (await authorizeDashboard(request, env, hostname, { allowBearer: true })).authorized;
}

type CapabilityAccess = ArtifactMetadata | "owner-only" | null;

// The capability token is checked before owner auth, so a wrong token always looks like a missing
// artifact and never reveals that an artifact is owner-only. Frame grants are accepted only on
// version-pinned routes (grantVersion), because each grant is bound to one version.
async function readCapabilityMetadata(
  request: Request,
  env: Env,
  hostname: string,
  id: string,
  credential: string,
  grantVersion: number | null,
): Promise<CapabilityAccess> {
  if (isFrameGrant(credential)) {
    if (grantVersion === null) return null;

    const metadata = await readFrameGrantMetadata(
      env,
      hostname,
      id,
      credential,
      grantVersion,
      "raw",
    );

    return metadata?.sandbox === "strict" ? metadata : null;
  }

  const metadata = await readAuthorizedMetadata(env, id, credential);

  if (!metadata) return null;

  if (isOwnerOnly(metadata) && !(await isOwnerRequest(request, env, hostname))) {
    return "owner-only";
  }

  return metadata;
}

async function readFrameGrantMetadata(
  env: Env,
  hostname: string,
  id: string,
  grant: string,
  version: number,
  route: FrameGrantRoute,
): Promise<ArtifactMetadata | null> {
  if (!isValidId(id)) return null;

  const stored = await readStoredMetadata(env, id);
  const metadata = stored?.metadata;

  if (
    !metadata ||
    metadata.deletedAt ||
    (metadata.expiresAt && Date.now() >= Date.parse(metadata.expiresAt))
  ) {
    return null;
  }

  const entry = metadata.versions.find((candidate) => candidate.version === version);

  if (!entry) return null;

  const valid = await verifyFrameGrant(
    env,
    grant,
    frameGrantBinding(metadata, entry, route),
    allowsEphemeralFrameKey(hostname, env),
  );

  return valid ? metadata : null;
}

function frameGrantBinding(
  metadata: ArtifactMetadata,
  entry: ArtifactVersion,
  route: FrameGrantRoute,
): FrameGrantBinding {
  return {
    id: metadata.id,
    version: entry.version,
    tokenHash: metadata.tokenHash,
    route,
    contentIdentity: [
      entry.contentKey,
      entry.contentSha256 ?? "",
      entry.manifest?.sha256 ?? "",
      entry.createdAt,
    ].join("|"),
  };
}

// Sends an unauthenticated visitor of an owner-only viewer URL to sign in, then straight back.
function ownerLoginRedirect(request: Request, env: Env, hostname: string): Response {
  const url = new URL(request.url);
  const viewerPath = `${url.pathname}${url.search}`;

  if (isAdminHostname(hostname, env)) {
    return loginRedirect(`/auth/login?next=${encodeURIComponent(viewerPath)}`);
  }

  const adminOrigin = configuredAdminOrigin(env, hostname);

  if (!adminOrigin) return siteNotFound();

  const next = `${publicOrigin(request, env)}${viewerPath}`;

  return loginRedirect(`${adminOrigin}/auth/login?next=${encodeURIComponent(next)}`);
}

function loginRedirect(location: string): Response {
  return new Response(null, { status: 302, headers: secureHeaders({ Location: location }) });
}

function configuredAdminOrigin(env: Env, hostname: string): string | null {
  const configured = env.PAGEBIN_ADMIN_ORIGIN?.trim();

  if (!configured) return hostname === "page-bin.com" ? "https://admin.page-bin.com" : null;

  try {
    const url = new URL(configured);

    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);

  return match?.[1] ?? null;
}

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const token = extractBearerToken(request);

  if (!token) {
    return false;
  }

  const staticToken = env.PAGEBIN_PUBLISH_TOKEN?.trim();

  if (staticToken) {
    const providedHash = await sha256Hex(token);
    const expectedHash = await sha256Hex(staticToken);

    if (constantTimeEqual(providedHash, expectedHash)) {
      return true;
    }
  }

  return (await verifyBearerToken(env.ARTIFACTS, token, "publish")) !== null;
}

async function readHtmlUpload(
  request: Request,
  env: Env,
): Promise<
  | { displayFilename: string; file: UploadedFile; form: FormData; html: string }
  | { error: string; status: 400 | 413 | 415 }
> {
  const maxBytes = readMaxBytes(env);
  const contentLength = readContentLength(request);

  if (contentLength !== null && contentLength > maxBytes + MAX_MULTIPART_OVERHEAD_BYTES) {
    return {
      error: "Upload request is larger than the configured upload limit.",
      status: 413,
    };
  }

  const formResult = await readMultipartForm(request);

  if ("error" in formResult) {
    return formResult;
  }

  const file = formResult.form.get("file");

  if (!isUploadedFile(file)) {
    return {
      error: "Missing file upload.",
      status: 400,
    };
  }

  if (!file.name.toLowerCase().endsWith(".html")) {
    return {
      error: "Only .html files are accepted.",
      status: 400,
    };
  }

  if (file.size > maxBytes) {
    return {
      error: "File is larger than the configured upload limit.",
      status: 413,
    };
  }

  const html = await readUtf8File(file);

  if (html === null) {
    return {
      error: "Uploaded HTML must be valid UTF-8 text.",
      status: 400,
    };
  }

  return {
    displayFilename: readDisplayFilename(formResult.form, file.name),
    file,
    form: formResult.form,
    html,
  };
}

async function readMultipartForm(
  request: Request,
): Promise<{ form: FormData } | { error: string; status: 400 | 415 }> {
  const contentType = request.headers.get("Content-Type") ?? "";

  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    return {
      error: "Publish requests must use multipart/form-data.",
      status: 415,
    };
  }

  try {
    return {
      form: await request.formData(),
    };
  } catch {
    return {
      error: "Invalid multipart form data.",
      status: 400,
    };
  }
}

function parsePublishOptions(form: FormData):
  | {
      ttlSeconds: number | null;
      sandbox: SandboxMode;
      review: boolean;
      reviewMode: ReviewMode;
      sharing: SharingChange;
      attributes: ArtifactAttributes;
    }
  | { error: string } {
  try {
    return {
      sandbox: parseSandbox(form.get("sandbox")),
      review: parsePublishReviewFormValue(form.get("review")),
      reviewMode: parseOptionalReviewModeFormValue(form.get("reviewMode")) ?? "owner",
      ttlSeconds: parseOptionalPositiveInt(form.get("ttlSeconds")),
      sharing: parseSharingForm(form),
      attributes: parseArtifactAttributes(form, "fold"),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Invalid publish options.",
    };
  }
}

// These functions validate multipart/JSON input and return concrete domain values.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
// Publishing folds a legacy `artifactType` (sent by CLIs older than tags) into `tags`. Updates drop
// it so an old CLI's inferred type never overwrites tags the owner chose.
function parseArtifactAttributes(
  form: FormData,
  legacyType: "fold" | "ignore",
): ArtifactAttributes {
  const value = form.get("attributes");

  if (value === null || value === "") {
    return {};
  }

  if (typeof value !== "string") {
    throw new Error("Artifact attributes must be JSON.");
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Artifact attributes must be valid JSON.");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Artifact attributes must be a JSON object.");
  }

  const allowedKeys = new Set([
    "title",
    "project",
    "repo",
    "sourceHost",
    "gitBranch",
    "gitCommit",
    "sourcePath",
    "tags",
    "artifactType",
    "status",
    "agent",
  ]);

  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown artifact attribute: ${key}.`);
    }
  }

  const tags = Object.hasOwn(parsed, "tags") ? readTagsAttribute(parsed.tags) : undefined;

  const storedTags =
    legacyType === "fold" && typeof parsed.artifactType === "string"
      ? migrateLegacyArtifactType({ artifactType: parsed.artifactType, tags: tags ?? [] }).tags
      : tags;

  // SAFETY: Every included attribute is validated above; the filter only removes absent values.
  return Object.fromEntries(
    Object.entries({
      title: readOptionalAttribute(parsed, "title", 200),
      project: readOptionalAttribute(parsed, "project", 200),
      repo: readOptionalAttribute(parsed, "repo", 2048),
      sourceHost: readOptionalAttribute(parsed, "sourceHost", 255),
      gitBranch: readOptionalAttribute(parsed, "gitBranch", 255),
      gitCommit: readOptionalAttribute(parsed, "gitCommit", 128),
      sourcePath: readOptionalAttribute(parsed, "sourcePath", 1024),
      agent: readOptionalAttribute(parsed, "agent", 255),
      tags: storedTags,
    }).filter(([, attribute]) => attribute !== undefined),
  ) as ArtifactAttributes;
}

function readOptionalAttribute(
  object: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | undefined {
  const value = object[key];

  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value !== "string" || value.length > maxLength || value.includes("\0")) {
    throw new Error(`Invalid artifact attribute: ${key}.`);
  }

  return value;
}

// An empty array is kept: on update it clears the stored tags.
function readTagsAttribute(value: unknown): string[] {
  return readTagList(value, "Invalid artifact attribute: tags");
}

function readTagList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((tag) => typeof tag === "string")) {
    throw new Error(`${label}. Expected an array of strings.`);
  }

  const result = normalizeTags(value);

  if (!result.ok) throw new Error(`${label}. ${result.error}`);

  return result.tags;
}

// `tags` replaces the list; `addTags` and `removeTags` edit it against the stored tags.
function parseTagEdit(body: Record<string, unknown>): TagEdit | null {
  const hasSet = Object.hasOwn(body, "tags");
  const hasAdd = Object.hasOwn(body, "addTags");
  const hasRemove = Object.hasOwn(body, "removeTags");

  if (hasSet && (hasAdd || hasRemove)) {
    throw new Error("Use either tags or addTags/removeTags, not both.");
  }

  if (hasSet) return { set: readTagList(body.tags, "Invalid tags") };

  if (!hasAdd && !hasRemove) return null;

  return {
    add: hasAdd ? readTagList(body.addTags, "Invalid addTags") : [],
    remove: hasRemove ? readTagList(body.removeTags, "Invalid removeTags") : [],
  };
}

// Content uploads send `tags` inside attributes; `addTags`/`removeTags` are JSON form fields.
function parseFormTagEdit(form: FormData, attributes: ArtifactAttributes): TagEdit | null {
  const body: Record<string, unknown> = Object.hasOwn(attributes, "tags")
    ? { tags: attributes.tags }
    : {};

  for (const key of ["addTags", "removeTags"] as const) {
    const value = form.get(key);

    if (value === null) continue;

    try {
      body[key] = JSON.parse(String(value));
    } catch {
      throw new Error(`Invalid ${key}. Expected a JSON array of strings.`);
    }
  }

  return parseTagEdit(body);
}

// The upload session API takes `addTags`/`removeTags` beside `attributes` in its JSON body.
function parseUploadTagEdit(
  body: Record<string, unknown>,
  attributes: ArtifactAttributes,
): { add: string[]; remove: string[] } | null {
  const edit = parseTagEdit({
    ...(Object.hasOwn(attributes, "tags") ? { tags: attributes.tags } : {}),
    ...(Object.hasOwn(body, "addTags") ? { addTags: body.addTags } : {}),
    ...(Object.hasOwn(body, "removeTags") ? { removeTags: body.removeTags } : {}),
  });

  return edit && "add" in edit ? edit : null;
}

// Applies an add/remove edit to the stored tags inside the caller's ETag-protected write, so a
// concurrent tag change is either kept or turns the write into a conflict, never silently lost.
function mergeAttributesWithTagEdit(
  previous: ArtifactAttributes | undefined,
  next: ArtifactAttributes,
  edit: TagEdit | null,
): { ok: true; attributes: ArtifactAttributes } | { ok: false; error: string } {
  if (!edit || "set" in edit) {
    return { ok: true, attributes: mergeArtifactAttributes(previous, next) };
  }

  const tags = applyTagEdit(previous?.tags ?? [], edit);

  if (!tags.ok) return tags;

  return { ok: true, attributes: mergeArtifactAttributes(previous, { ...next, tags: tags.tags }) };
}

// Later attributes win; an empty tag list removes the key instead of storing [].
function mergeArtifactAttributes(
  previous: ArtifactAttributes | undefined,
  next: ArtifactAttributes,
): ArtifactAttributes {
  const merged = { ...previous, ...next };

  if (merged.tags?.length === 0) delete merged.tags;

  return merged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readDisplayFilename(form: FormData, fallback: string): string {
  const value = form.get("filename");

  if (typeof value !== "string") {
    return normalizeDisplayFilename(fallback);
  }

  return normalizeDisplayFilename(value) || normalizeDisplayFilename(fallback);
}

function normalizeDisplayFilename(value: string): string {
  const normalized = value.trim().replaceAll("\0", "").replaceAll("\\", "/");

  const filename = normalized
    .split("/")
    .filter((part) => part.length > 0)
    .at(-1);

  return filename?.slice(0, 255) ?? "";
}

function parseOptionalPositiveInt(value: unknown): number | null {
  if (value === null || value === "") {
    return null;
  }

  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new Error("TTL must be a positive integer number of seconds.");
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed > MAX_TTL_SECONDS) {
    throw new Error("TTL must be 10 years or less.");
  }

  return parsed;
}

function parseUpdateTtl(value: unknown): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === null || value === "never") {
    return null;
  }

  const normalized = typeof value === "number" ? String(value) : value;

  if (typeof normalized !== "string" || !/^[1-9]\d*$/.test(normalized)) {
    throw new Error("TTL must be a positive integer number of seconds or never.");
  }

  const parsed = Number(normalized);

  if (!Number.isSafeInteger(parsed) || parsed > MAX_TTL_SECONDS) {
    throw new Error("TTL must be 10 years or less.");
  }

  return parsed;
}

function updatedExpiration(
  current: string | null,
  ttlSeconds: number | null | undefined,
  updatedAt: string,
): string | null {
  if (ttlSeconds === undefined) {
    return current;
  }

  return ttlSeconds === null
    ? null
    : new Date(Date.parse(updatedAt) + ttlSeconds * 1000).toISOString();
}

function updatePayload(metadata: ArtifactMetadata, url: string | null = null): UpdatePayload {
  return {
    id: metadata.id,
    filename: metadata.filename,
    updatedAt: metadata.updatedAt,
    expiresAt: metadata.expiresAt,
    sandbox: metadata.sandbox,
    review: metadata.review,
    reviewMode: metadata.reviewMode,
    size: metadata.size,
    revision: metadata.revision,
    version: artifactHead(metadata).version,
    contentSha256: metadata.contentSha256,
    ...sharingFields(metadata),
    attributes: metadata.attributes,
    ...(url === null ? {} : { url }),
  };
}

const SHARED_REVIEW_SANDBOX_ERROR = "Shared review mode requires the standard sandbox.";

const MEDIA_REVIEW_ERROR = "Review is not supported for media artifacts.";

const SHARED_REVIEW_DOCUMENT_ERROR =
  "Shared review mode is only supported for HTML/Markdown documents.";

const SHARED_TO_OWNER_ERROR =
  "Switching a shared artifact back to owner mode requires reissuing its viewer link (--reissue).";

// Shared comments render through the injected frame script, which only standard-sandbox
// documents receive.
function reviewSettingsError(
  review: boolean,
  reviewMode: ReviewMode,
  sandbox: SandboxMode,
  isDocument: boolean,
): string | null {
  if (!review || reviewMode !== "shared") return null;

  if (sandbox !== "standard") return SHARED_REVIEW_SANDBOX_ERROR;

  return isDocument ? null : SHARED_REVIEW_DOCUMENT_ERROR;
}

// Shared reviewers hold the viewer link, so leaving shared mode must revoke it or they would
// keep reading (and answering decisions on) an owner-only review.
interface StoredReviewSettings {
  review: boolean;
  reviewMode: ReviewMode;
  sandbox: SandboxMode;
}

function reviewChangeError(
  previous: StoredReviewSettings,
  review: boolean | undefined,
  reviewMode: ReviewMode | undefined,
  reissue: boolean,
  isDocument: boolean,
): Response | null {
  const settingsError = reviewSettingsError(
    review ?? previous.review,
    reviewMode ?? previous.reviewMode,
    previous.sandbox,
    isDocument,
  );

  if (settingsError) return json({ error: settingsError }, 400);

  if (previous.reviewMode === "shared" && reviewMode === "owner" && !reissue) {
    return json({ error: SHARED_TO_OWNER_ERROR }, 409);
  }

  return null;
}

const METADATA_UPDATE_KEYS = [
  "ttlSeconds",
  "review",
  "reviewMode",
  "reissue",
  "tags",
  "addTags",
  "removeTags",
  "visibility",
  "shareTtlSeconds",
  "archived",
];

const NEW_ARTIFACT_SHARING: ArtifactSharing = {
  visibility: "link",
  shareExpiresAt: null,
  archived: false,
};

const ARCHIVED_LINK_ERROR =
  "Archived artifacts are owner-only. Unarchive the artifact before sharing it by link.";

const OWNER_SHARE_TTL_ERROR =
  "A share expiry applies only to link visibility; an owner-only artifact has no link access to expire.";

interface SharingChange {
  visibility?: ArtifactVisibility | undefined;
  shareTtlSeconds?: number | null | undefined;
  archived?: boolean | undefined;
}

interface SharingTransition {
  sharing: ArtifactSharing;
  changed: boolean;
  // Link holders lose access, so the capability token must rotate.
  revokesLink: boolean;
}

// Archiving forces owner visibility; unarchiving keeps it. Owner visibility never carries a share
// expiry. An explicit link visibility without a share TTL shares with no expiry.
function sharingTransition(
  previous: ArtifactSharing,
  change: SharingChange,
  nowIso: string,
): SharingTransition | { error: string } {
  const archived = change.archived ?? previous.archived;

  if (archived && change.visibility === "link") return { error: ARCHIVED_LINK_ERROR };

  const visibility: ArtifactVisibility =
    change.archived === true ? "owner" : (change.visibility ?? previous.visibility);

  const shareTtlSeconds = change.shareTtlSeconds;

  if (visibility === "owner" && shareTtlSeconds !== undefined && shareTtlSeconds !== null) {
    return { error: OWNER_SHARE_TTL_ERROR };
  }

  let shareExpiresAt = previous.shareExpiresAt;

  if (visibility === "owner" || shareTtlSeconds === null) {
    shareExpiresAt = null;
  } else if (shareTtlSeconds !== undefined) {
    shareExpiresAt = new Date(Date.parse(nowIso) + shareTtlSeconds * 1000).toISOString();
  } else if (change.visibility === "link") {
    shareExpiresAt = null;
  }

  const sharing: ArtifactSharing = { visibility, shareExpiresAt, archived };

  return {
    sharing,
    changed:
      sharing.visibility !== previous.visibility ||
      sharing.shareExpiresAt !== previous.shareExpiresAt ||
      sharing.archived !== previous.archived,
    revokesLink: previous.visibility === "link" && visibility === "owner",
  };
}

function entrypointFile(entry: ArtifactVersion): StoredFile | undefined {
  const manifest = entry.manifest;

  return manifest?.files.find((file) => file.path === manifest.entrypoint);
}

function isDocumentEntry(entry: ArtifactVersion): boolean {
  return entry.manifest
    ? contentKind(entrypointFile(entry)?.contentType ?? "") === "document"
    : true;
}

function isMediaKind(kind: ReturnType<typeof contentKind>): kind is "image" | "video" | "audio" {
  return kind === "image" || kind === "video" || kind === "audio";
}

interface ViewerTokenRotation {
  token: string;
  tokenHash: string;
  encryptedToken: EncryptedViewerToken | null;
}

async function rotateViewerToken(env: Env, id: string): Promise<ViewerTokenRotation> {
  const token = randomBase64Url(32);

  return {
    token,
    tokenHash: await sha256Hex(token),
    encryptedToken: await encryptViewerToken(env, id, token),
  };
}

function withViewerToken(
  metadata: ArtifactMetadata,
  rotation: ViewerTokenRotation | null,
): ArtifactMetadata {
  if (!rotation) return metadata;

  const { encryptedToken: _previousEncryptedToken, ...rest } = metadata;

  return {
    ...rest,
    tokenHash: rotation.tokenHash,
    ...(rotation.encryptedToken ? { encryptedToken: rotation.encryptedToken } : {}),
  };
}

function rotatedViewerUrl(
  request: Request,
  env: Env,
  id: string,
  rotation: ViewerTokenRotation | null,
): string | null {
  return rotation ? `${publicOrigin(request, env)}/p/${id}/${rotation.token}` : null;
}

function parseSandbox(value: unknown): SandboxMode {
  if (value === null || value === "") {
    return "standard";
  }

  if (value === "standard" || value === "strict") {
    return value;
  }

  throw new Error("Invalid sandbox mode.");
}

function parseReviewBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;

  throw new Error("Review must be a boolean.");
}

function parsePublishReviewFormValue(value: unknown): boolean {
  return parseOptionalReviewFormValue(value) ?? true;
}

function parseOptionalReviewFormValue(value: unknown): boolean | undefined {
  if (value === null) return undefined;

  if (value === "true") return true;

  if (value === "false") return false;

  throw new Error("Review must be true or false.");
}

function parseReviewMode(value: unknown): ReviewMode {
  if (value === "owner" || value === "shared") return value;

  throw new Error('Review mode must be "owner" or "shared".');
}

function parseOptionalReviewModeFormValue(value: unknown): ReviewMode | undefined {
  return value === null ? undefined : parseReviewMode(value);
}

function parseReissueBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;

  throw new Error("Reissue must be a boolean.");
}

function parseReissueFormValue(value: unknown): boolean {
  if (value === null || value === "false") return false;

  if (value === "true") return true;

  throw new Error("Reissue must be true or false.");
}

function parseVisibility(value: unknown): ArtifactVisibility {
  if (value === "link" || value === "owner") return value;

  throw new Error('Visibility must be "link" or "owner".');
}

function parseShareTtl(value: unknown): number | null {
  if (value === null || value === "never") return null;

  try {
    const parsed = parseUpdateTtl(value);

    if (parsed === undefined || parsed === null) throw new Error("missing");

    return parsed;
  } catch {
    throw new Error(
      "Share TTL must be a positive integer number of seconds (10 years or less) or never.",
    );
  }
}

function parseArchivedBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;

  throw new Error("Archived must be a boolean.");
}

function parseSharingForm(form: FormData): SharingChange {
  const visibility = form.get("visibility");
  const shareTtl = form.get("shareTtlSeconds");
  const archived = form.get("archived");

  if (archived !== null && archived !== "true" && archived !== "false") {
    throw new Error("Archived must be true or false.");
  }

  return {
    ...(visibility === null ? {} : { visibility: parseVisibility(visibility) }),
    ...(shareTtl === null ? {} : { shareTtlSeconds: parseShareTtl(shareTtl) }),
    ...(archived === null ? {} : { archived: archived === "true" }),
  };
}

function parseSharingJson(body: Record<string, unknown>): SharingChange {
  return {
    ...(body.visibility === undefined ? {} : { visibility: parseVisibility(body.visibility) }),
    ...(body.shareTtlSeconds === undefined
      ? {}
      : { shareTtlSeconds: parseShareTtl(body.shareTtlSeconds) }),
    ...(body.archived === undefined ? {} : { archived: parseArchivedBoolean(body.archived) }),
  };
}

async function readUtf8File(file: UploadedFile): Promise<string | null> {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      await file.arrayBuffer(),
    );
  } catch {
    return null;
  }
}

function isUploadedFile(value: unknown): value is UploadedFile {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    "size" in value &&
    "arrayBuffer" in value &&
    typeof value.name === "string" &&
    typeof value.size === "number" &&
    typeof value.arrayBuffer === "function"
  );
}

// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type

function readMaxBytes(env: Env): number {
  const parsed = Number(env.PAGEBIN_MAX_BYTES ?? DEFAULT_MAX_BYTES);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_MAX_BYTES;
  }

  return Math.min(parsed, DEFAULT_MAX_BYTES);
}

function readContentLength(request: Request): number | null {
  const value = request.headers.get("Content-Length");

  if (!value) {
    return DEFAULT_MAX_BYTES + MAX_MULTIPART_OVERHEAD_BYTES + 1;
  }

  if (!/^\d+$/.test(value)) {
    return DEFAULT_MAX_BYTES + MAX_MULTIPART_OVERHEAD_BYTES + 1;
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed)) {
    return DEFAULT_MAX_BYTES + MAX_MULTIPART_OVERHEAD_BYTES + 1;
  }

  return parsed;
}

function htmlKey(id: string): string {
  return `artifacts/${id}/index.html`;
}

function metadataKey(id: string): string {
  return `artifacts/${id}/metadata.json`;
}

function watchLeaseKey(id: string): string {
  return `artifacts/${id}/watch-lease.json`;
}

function thumbnailKey(id: string): string {
  return `artifacts/${id}/thumbnail`;
}

function applyThumbnailCustomMetadata(
  entry: DashboardIndexEntry,
  customMetadata: Record<string, string>,
): void {
  const expectedVersion = entry.contentSha256 ?? String(entry.revision);

  if (customMetadata.version !== expectedVersion) return;

  entry.thumbnailVersion = expectedVersion;

  if (entry.kind === "video") {
    const duration = parseMediaDuration(customMetadata.duration);

    if (duration !== undefined && duration !== null) {
      entry.mediaDuration = duration;
    }
  }
}

function versionedHtmlKey(id: string, revision: number): string {
  return `artifacts/${id}/content/${revision}-${randomBase64Url(8)}.html`;
}

function isArtifactContentKey(key: string): boolean {
  return key.endsWith("/index.html") || key.includes("/content/");
}

async function deleteArtifactContent(env: Env, id: string): Promise<void> {
  let cursor: string | undefined;

  do {
    const options: R2ListOptions = cursor
      ? { cursor, prefix: `artifacts/${id}/` }
      : { prefix: `artifacts/${id}/` };

    const result = await env.ARTIFACTS.list(options);

    cursor = result.truncated ? result.cursor : undefined;

    for (const object of result.objects) {
      if (object.key !== metadataKey(id)) {
        await env.ARTIFACTS.delete(object.key);
      }
    }
  } while (cursor);
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);

  return base64Url(bytes);
}

function publicOrigin(request: Request, env: Env): string {
  const configured = env.PAGEBIN_PUBLIC_ORIGIN?.trim();

  if (!configured) {
    return new URL(request.url).origin;
  }

  const url = new URL(configured);

  return url.origin;
}

async function encryptViewerToken(
  env: Env,
  id: string,
  token: string,
): Promise<EncryptedViewerToken | null> {
  const key = await importCapabilityKey(env);

  if (!key) {
    return null;
  }

  const keyVersion = env.PAGEBIN_CAPABILITY_KEY_VERSION?.trim() || "v1";
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(`${id}:${keyVersion}`),
    },
    key,
    new TextEncoder().encode(token),
  );

  return {
    ciphertext: base64Url(new Uint8Array(ciphertext)),
    iv: base64Url(iv),
    keyVersion,
  };
}

async function decryptViewerToken(
  env: Env,
  id: string,
  encrypted: EncryptedViewerToken,
): Promise<string | null> {
  const configuredVersion = env.PAGEBIN_CAPABILITY_KEY_VERSION?.trim() || "v1";

  if (encrypted.keyVersion !== configuredVersion) {
    return null;
  }

  const key = await importCapabilityKey(env);

  if (!key) {
    return null;
  }

  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decodeBase64Url(encrypted.iv),
        additionalData: new TextEncoder().encode(`${id}:${encrypted.keyVersion}`),
      },
      key,
      decodeBase64Url(encrypted.ciphertext),
    );

    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(plaintext);
  } catch {
    return null;
  }
}

async function importCapabilityKey(env: Env): Promise<CryptoKey | null> {
  const value = env.PAGEBIN_CAPABILITY_KEY?.trim();

  if (!value) {
    return null;
  }

  const bytes = decodeBase64Url(value);

  if (bytes.byteLength !== 32) {
    throw new Error("PAGEBIN_CAPABILITY_KEY must be a base64url-encoded 32-byte key.");
  }

  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.max(leftBytes.length, rightBytes.length);
  let difference = leftBytes.length ^ rightBytes.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }

  return difference === 0;
}

// allow-same-origin is only safe on a usercontent host: on the viewer's host it would let the
// artifact's scripts reach into the viewer and remove their own sandbox.
function iframeSandboxAttribute(mode: SandboxMode, usercontentFrame: boolean): string {
  if (mode === "strict") {
    return " sandbox";
  }

  return ` sandbox="${STANDARD_SANDBOX}${usercontentFrame ? " allow-same-origin" : ""}"`;
}

function iframePermissionsAttribute(mode: SandboxMode): string {
  if (mode === "strict") {
    return "";
  }

  return ` allow="${STANDARD_IFRAME_PERMISSIONS}" allowfullscreen`;
}

function rawSandboxCsp(mode: SandboxMode): string {
  if (mode === "strict") {
    return "sandbox";
  }

  return `sandbox ${STANDARD_SANDBOX}`;
}

function isValidId(id: string): boolean {
  return ID_PATTERN.test(id);
}

// Stored attributes predate validation (retired `status` and `artifactType`, hand-edited `tags`),
// so readers rebuild them: a legacy type folds into tags and invalid tag values are dropped.
function normalizeStoredAttributes(stored: ArtifactAttributes | undefined): ArtifactAttributes {
  const attributes: ArtifactAttributes & { status?: unknown; artifactType?: unknown } = {
    ...stored,
  };

  delete attributes.status;

  const tags = sanitizeStoredTags(
    Object.hasOwn(attributes, "artifactType")
      ? migrateLegacyArtifactType({ ...attributes, tags: sanitizeStoredTags(attributes.tags) }).tags
      : attributes.tags,
  );

  delete attributes.artifactType;

  if (tags) attributes.tags = tags;
  else delete attributes.tags;

  return attributes;
}

function normalizeMetadata(metadata: ArtifactMetadata): ArtifactMetadata {
  const attributes = normalizeStoredAttributes(metadata.attributes);
  const updatedAt = metadata.updatedAt ?? metadata.createdAt;
  const contentKey = metadata.contentKey ?? htmlKey(metadata.id);
  const contentSha256 = metadata.contentSha256 ?? null;

  let versions =
    Array.isArray(metadata.versions) && metadata.versions.length > 0
      ? metadata.versions
      : [
          {
            version: 1,
            contentKey,
            contentSha256,
            size: metadata.size,
            createdAt: updatedAt,
          },
        ];

  if (!versions.some((entry) => entry.contentKey === contentKey)) {
    versions = appendArtifactVersion(versions, {
      version: lastArtifactVersion(versions).version + 1,
      contentKey,
      contentSha256,
      size: metadata.size,
      createdAt: updatedAt,
    });
  }

  const storedCurrent = versions.find((entry) => entry.version === metadata.currentVersion);

  const currentEntry =
    storedCurrent && storedCurrent.contentKey === contentKey
      ? storedCurrent
      : ([...versions].reverse().find((entry) => entry.contentKey === contentKey) ??
        lastArtifactVersion(versions));

  const currentVersion = currentEntry.version;

  return {
    ...metadata,
    updatedAt,
    revision: metadata.revision ?? 1,
    review: metadata.review ?? true,
    reviewMode: metadata.reviewMode === "shared" ? "shared" : "owner",
    visibility: metadata.visibility === "owner" ? "owner" : "link",
    shareExpiresAt: metadata.shareExpiresAt ?? null,
    archived: metadata.archived === true,
    contentKey,
    contentSha256,
    versions,
    currentVersion,
    attributes,
  };
}

function lastArtifactVersion(versions: ArtifactVersion[]): ArtifactVersion {
  const version = versions.at(-1);

  if (!version) throw new Error("Artifact content history is empty.");

  return version;
}

function artifactHead(metadata: ArtifactMetadata): ArtifactVersion {
  const head =
    metadata.versions.find((entry) => entry.version === metadata.currentVersion) ??
    metadata.versions[metadata.versions.length - 1];

  if (!head) {
    throw new Error(`Artifact ${metadata.id} has no version history.`);
  }

  return head;
}

function appendArtifactVersion(
  versions: ArtifactVersion[],
  version: ArtifactVersion,
): ArtifactVersion[] {
  return [...versions, version].slice(-MAX_ARTIFACT_VERSIONS);
}

function artifactVersionSummaries(metadata: ArtifactMetadata): ArtifactVersionSummary[] {
  const head = artifactHead(metadata);

  return metadata.versions.map((entry) => ({
    version: entry.version,
    size: entry.size,
    createdAt: entry.createdAt,
    contentSha256: entry.contentSha256,
    current: entry.version === head.version,
  }));
}

function parseArtifactVersionNumber(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) {
    return null;
  }

  const version = Number(value);

  return Number.isSafeInteger(version) ? version : null;
}

async function readStoredMetadata(env: Env, id: string): Promise<StoredArtifactMetadata | null> {
  const object = await env.ARTIFACTS.get(metadataKey(id));

  if (!object) {
    return null;
  }

  return {
    // SAFETY: This private metadata key is Worker-owned and written using ArtifactMetadata;
    // legacy fields are reconciled by normalizeMetadata.
    metadata: normalizeMetadata(JSON.parse(await object.text()) as ArtifactMetadata),
    etag: object.etag,
  };
}

async function writeMetadataIfMatch(
  env: Env,
  id: string,
  metadata: ArtifactMetadata,
  etag: string,
): Promise<boolean> {
  const result = await env.ARTIFACTS.put(metadataKey(id), JSON.stringify(metadata), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
    },
    onlyIf: { etagMatches: etag },
  });

  return result !== null;
}

function tombstoneMetadata(metadata: ArtifactMetadata): ArtifactMetadata {
  return {
    ...metadata,
    deletedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    revision: metadata.revision + 1,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function json<T>(payload: T, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: secureHeaders({
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
    }),
  });
}

function etagHeaderMatches(headerValue: string | null, currentEtag: string): boolean {
  if (!headerValue) return false;

  const trimmed = headerValue.trim();

  if (trimmed === "*") return true;

  const normalize = (value: string): string => value.trim().replace(/^W\//, "");
  const target = normalize(currentEtag);

  return trimmed.split(",").some((candidate) => normalize(candidate) === target);
}

function text(body: string, status = 200, headers: HeadersInit = {}): Response {
  return new Response(body, {
    status,
    headers: secureHeaders(headers),
  });
}

function notFound(): Response {
  return text("Not found.\n", 404, {
    "Content-Type": "text/plain; charset=utf-8",
  });
}

function siteNotFound(): Response {
  return text(NOT_FOUND_HTML, 404, {
    "Content-Security-Policy":
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    "Content-Type": "text/html; charset=utf-8",
  });
}

function misdirected(): Response {
  return text("Misdirected request.\n", 421, { "Content-Type": "text/plain; charset=utf-8" });
}

function conflict(): Response {
  return json({ error: "Artifact changed concurrently. Retry the request." }, 409);
}

function secureHeaders(headers: HeadersInit = {}): Headers {
  const next = new Headers(headers);

  next.set("Cache-Control", "private, max-age=0, no-store, no-transform");
  next.set("Referrer-Policy", "no-referrer");
  next.set("X-Content-Type-Options", "nosniff");
  next.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  next.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");

  return next;
}

interface UploadSession {
  id: string;
  baseEtag: string | null;
  expiresAt: number;
  filename: string;
  manifest: ContentManifest;
  sandbox: SandboxMode;
  review?: boolean | undefined;
  reviewMode?: ReviewMode | undefined;
  reissue?: boolean | undefined;
  ttlSeconds?: number | null | undefined;
  sharing?: SharingChange | undefined;
  attributes: ArtifactAttributes;
  tagEdit?: { add: string[]; remove: string[] } | undefined;
}

function sessionKey(id: string, session: string): string {
  return `artifacts/${id}/content/session-${session}.json`;
}

function manifestRawPath(id: string, token: string, entry: ArtifactVersion): string {
  return `/raw/${encodeURIComponent(id)}/${encodeURIComponent(token)}/v/${entry.version}/${filePathUrl(entry.manifest!.entrypoint)}`;
}

function pinnedRawPath(id: string, credential: string, entry: ArtifactVersion): string {
  return entry.manifest
    ? manifestRawPath(id, credential, entry)
    : `/raw/${encodeURIComponent(id)}/${encodeURIComponent(credential)}/v/${entry.version}`;
}

function framePath(id: string, token: string, entry: ArtifactVersion): string {
  const entrypoint = entry.manifest ? `/${filePathUrl(entry.manifest.entrypoint)}` : "";

  return `/frame/${encodeURIComponent(id)}/${encodeURIComponent(token)}/v/${entry.version}${entrypoint}`;
}

async function routeUsercontent(request: Request, env: Env, url: URL): Promise<Response> {
  // A service worker would outlive updates, reissues, and deletion of the artifact it controls.
  if (request.headers.get("Service-Worker") === "script") return siteNotFound();

  if ((request.method === "GET" || request.method === "HEAD") && FRAME_PATH.test(url.pathname)) {
    return serveFrame(request, env, url);
  }

  return siteNotFound();
}

async function serveFrame(request: Request, env: Env, url: URL): Promise<Response> {
  const match = FRAME_PATH.exec(url.pathname);

  if (!match?.[1] || !match[2] || !match[3]) return siteNotFound();

  const [, id, token, version, encodedPath] = match;

  if (
    isUsercontentHostname(url.hostname, env) &&
    url.origin !== (await usercontentOrigin(env, id))
  ) {
    return siteNotFound();
  }

  const grant = isFrameGrant(token);

  const metadata = grant
    ? await readFrameGrantMetadata(env, url.hostname, id, token, Number(version), "frame")
    : await readAuthorizedMetadata(env, id, token);

  // A static capability token never opens an owner-only frame: the frame origin cannot see the
  // owner's session, so only a grant minted by an authorized viewer may.
  if (!metadata || metadata.sandbox === "strict" || (!grant && isOwnerOnly(metadata))) {
    return siteNotFound();
  }

  const entry = metadata.versions.find((candidate) => candidate.version === Number(version));

  if (!entry) return siteNotFound();

  return serveFile(request, env, metadata, entry, encodedPath, "frame");
}

function usercontentHostSuffix(env: Env): string | null {
  const template = env.PAGEBIN_USERCONTENT_ORIGIN?.trim();
  const viewerOrigin = configuredViewerOrigin(env);

  if (!template || !viewerOrigin || !/^https?:\/\/\{label\}\./.test(template)) {
    return null;
  }

  try {
    const url = new URL(template.replace(USERCONTENT_LABEL_PLACEHOLDER, "x"));
    const suffix = url.hostname.slice(2);
    const viewerHostname = new URL(viewerOrigin).hostname.replace(/\.+$/, "");

    // The label must survive parsing, and the namespace must sit outside the viewer's own
    // hosts, or every artifact would share the viewer's origin or capture its API hosts.
    const isolated =
      url.hostname.startsWith("x.") &&
      !url.hostname.endsWith(".") &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      viewerHostname !== suffix &&
      !viewerHostname.endsWith(`.${suffix}`);

    return isolated ? suffix : null;
  } catch {
    return null;
  }
}

// Covers the whole namespace, including nested and trailing-dot hosts, so none of them reach
// the main router. serveFrame then requires the artifact's exact canonical origin.
function isUsercontentHostname(hostname: string, env: Env): boolean {
  const suffix = usercontentHostSuffix(env);
  const host = hostname.replace(/\.+$/, "");

  return suffix !== null && (host === suffix || host.endsWith(`.${suffix}`));
}

async function usercontentOrigin(env: Env, id: string): Promise<string | null> {
  const template = env.PAGEBIN_USERCONTENT_ORIGIN?.trim();

  if (!template || usercontentHostSuffix(env) === null) return null;

  const label = (await sha256Hex(`pagebin-usercontent:${id}`)).slice(0, 32);

  return new URL(template.replace(USERCONTENT_LABEL_PLACEHOLDER, label)).origin;
}

async function documentFrameOrigin(env: Env, metadata: ArtifactMetadata): Promise<string | null> {
  return metadata.sandbox === "strict" ? null : usercontentOrigin(env, metadata.id);
}

function configuredViewerOrigin(env: Env): string | null {
  const configured = env.PAGEBIN_PUBLIC_ORIGIN?.trim();

  if (!configured) return null;

  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

function frameDocumentCsp(request: Request, env: Env): string {
  const viewerOrigin = configuredViewerOrigin(env);

  if (viewerOrigin && isUsercontentHostname(new URL(request.url).hostname, env)) {
    return `sandbox ${STANDARD_SANDBOX} allow-same-origin; frame-ancestors ${viewerOrigin}`;
  }

  return `sandbox ${STANDARD_SANDBOX}; frame-ancestors 'self'`;
}

function viewerCsp(frameOrigin: string | null): string {
  const frameSources = frameOrigin ? `'self' ${frameOrigin}` : "'self'";

  return `default-src 'none'; connect-src 'self'; frame-src ${frameSources}; img-src 'self'; media-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

// The frame posts review messages to this origin. Without a usercontent origin the frame shares
// the viewer's host with an opaque origin, so it must use "*"; its CSP's frame-ancestors 'self'
// still guarantees that the parent is the viewer.
function frameViewerOrigin(request: Request, env: Env): string {
  const viewerOrigin = configuredViewerOrigin(env);

  return viewerOrigin && isUsercontentHostname(new URL(request.url).hostname, env)
    ? viewerOrigin
    : "*";
}

function withFrameScript(response: Response, script: string): Response {
  let injected = false;

  // The script goes first inside an explicit <head>, or before the first element after <html>.
  // Inserting before <html> or <head> would make the parser open an implicit head and drop the
  // document's own <head> attributes; inserting before the doctype would force quirks mode.
  return new HTMLRewriter()
    .on("*", {
      element(element) {
        const tagName = element.tagName.toLowerCase();

        if (injected || tagName === "html") return;

        injected = true;

        if (tagName === "head") {
          element.prepend(script, { html: true });
        } else {
          element.before(script, { html: true });
        }
      },
    })
    .onDocument({
      end(end) {
        if (!injected) end.append(script, { html: true });
      },
    })
    .transform(response);
}

function viewerFrame(
  id: string,
  token: string,
  metadata: ArtifactMetadata,
  entry: ArtifactVersion,
  rawPath: string,
  frameOrigin: string | null,
): string {
  const title = escapeHtml(entry.filename ?? metadata.filename);

  if (isPdfEntry(entry)) {
    // This frame contains our trusted reader, never uploaded HTML. PDF scripts are disabled.
    const reader = `/pdfjs/web/viewer.html?file=${encodeURIComponent(rawPath)}#zoom=page-width`;

    return `<iframe id="pagebin-frame" sandbox="allow-scripts allow-same-origin allow-downloads allow-modals allow-popups" src="${escapeHtml(reader)}" title="${title}" allow="fullscreen"></iframe>`;
  }

  const sandbox = iframeSandboxAttribute(metadata.sandbox, frameOrigin !== null);

  const src =
    metadata.sandbox === "strict" ? rawPath : `${frameOrigin ?? ""}${framePath(id, token, entry)}`;

  return `<iframe id="pagebin-frame"${sandbox}${iframePermissionsAttribute(metadata.sandbox)} src="${escapeHtml(src)}" title="${title}"></iframe>`;
}

function parseByteRange(
  requested: string,
  size: number,
): { offset: number; length: number; start: number; end: number } | "invalid" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(requested);

  if (!match || (!match[1] && !match[2])) return null;

  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
    return "invalid";
  }

  return { offset: start, length: end - start + 1, start, end };
}

async function serveFile(
  request: Request,
  env: Env,
  metadata: ArtifactMetadata,
  entry: ArtifactVersion,
  encodedPath: string | undefined,
  route: FileRoute,
  cacheControl?: string,
): Promise<Response> {
  const download = route === "download";
  let path: string;

  try {
    path =
      encodedPath === undefined
        ? (entry.manifest?.entrypoint ?? metadata.filename)
        : decodeURIComponent(encodedPath);
  } catch {
    return siteNotFound();
  }

  if (!validPath(path)) return siteNotFound();

  const file = entry.manifest
    ? entry.manifest.files.find((f) => f.path === path)
    : {
        objectKey: entry.contentKey,
        contentType: "text/html; charset=utf-8",
        size: entry.size,
        path,
      };

  if (!file) return siteNotFound();

  const isDocument = file.contentType.startsWith("text/html");

  // An entry document must have a canonical filename URL so relative references stay version-pinned.
  if (!encodedPath && entry.manifest && !download && isDocument) {
    const url = new URL(request.url);
    const token = url.pathname.split("/")[3]!;

    url.pathname =
      route === "frame"
        ? framePath(metadata.id, token, entry)
        : manifestRawPath(metadata.id, token, entry);

    return new Response(null, {
      status: 307,
      headers: secureHeaders({ Location: url.toString() }),
    });
  }

  const safeInline =
    file.contentType === "application/pdf" ||
    /^(image\/(png|jpeg|gif|webp|avif|svg\+xml)|video\/(mp4|webm|quicktime)|audio\/(mpeg|wav|ogg|mp4))$/.test(
      file.contentType,
    ) ||
    /^(text\/(html|css|javascript|plain))(;|$)/.test(file.contentType);

  const buildHeaders = (size?: number, httpEtag?: string): Headers => {
    const headers = secureHeaders({
      "Content-Type": safeInline ? file.contentType : "application/octet-stream",
      "Content-Disposition": `${download || !safeInline ? "attachment" : "inline"}; filename="download"; filename*=UTF-8''${encodeURIComponent(path.split("/").pop()!).replaceAll("'", "%27")}`,
      "Content-Security-Policy": isDocument
        ? route === "frame"
          ? frameDocumentCsp(request, env)
          : rawSandboxCsp(metadata.sandbox)
        : "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    });

    if (cacheControl) {
      headers.set("Cache-Control", cacheControl);
    }

    if (size !== undefined) {
      headers.set("Content-Length", String(size));
      headers.set("Accept-Ranges", "bytes");
    }

    if (httpEtag !== undefined) {
      headers.set("ETag", httpEtag);
    }

    return headers;
  };

  const injectsFrameScript = route === "frame" && isDocument;

  if (request.method === "HEAD") {
    const head = await env.ARTIFACTS.head(file.objectKey);

    if (!head) return siteNotFound();

    const headers = injectsFrameScript ? buildHeaders() : buildHeaders(head.size, head.httpEtag);

    return new Response(null, { headers });
  }

  if (injectsFrameScript) {
    const object = await env.ARTIFACTS.get(file.objectKey);

    if (!object) return siteNotFound();

    return withFrameScript(
      new Response(object.body, { status: 200, headers: buildHeaders() }),
      frameScriptTag(frameViewerOrigin(request, env), metadata.review, metadata.reviewMode),
    );
  }

  const requested = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  const ifNoneMatch = request.headers.get("If-None-Match");

  if (!requested) {
    if (ifNoneMatch) {
      const head = await env.ARTIFACTS.head(file.objectKey);

      if (!head) return siteNotFound();

      const headers = buildHeaders(head.size, head.httpEtag);

      if (etagHeaderMatches(ifNoneMatch, head.httpEtag)) {
        return new Response(null, { status: 304, headers });
      }

      const object = await env.ARTIFACTS.get(file.objectKey);

      if (!object) return siteNotFound();

      return new Response(object.body, { status: 200, headers });
    }

    const object = await env.ARTIFACTS.get(file.objectKey);

    if (!object) return siteNotFound();

    const size = object.size ?? file.size;
    const headers = buildHeaders(size, object.httpEtag);

    return new Response(object.body, { status: 200, headers });
  }

  if (!ifRange && file.size > 0) {
    const parsed = parseByteRange(requested, file.size);

    if (parsed !== null && parsed !== "invalid") {
      const object = await env.ARTIFACTS.get(file.objectKey, {
        range: { offset: parsed.offset, length: parsed.length },
      });

      if (!object) return siteNotFound();

      const actualSize = object.size ?? file.size;

      if (actualSize === file.size) {
        const headers = buildHeaders(parsed.length, object.httpEtag);
        headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${actualSize}`);

        return new Response(object.body, { status: 206, headers });
      }

      await object.body?.cancel().catch(() => undefined);
    }
  }

  const head = await env.ARTIFACTS.head(file.objectKey);

  if (!head) return siteNotFound();

  const headers = buildHeaders(head.size, head.httpEtag);
  let range: { offset: number; length: number } | undefined;

  if (!ifRange || ifRange === head.httpEtag) {
    const parsed = parseByteRange(requested, head.size);

    if (parsed === "invalid") {
      headers.set("Content-Range", `bytes */${head.size}`);
      headers.set("Content-Length", "0");

      return new Response(null, { status: 416, headers });
    }

    if (parsed !== null) {
      range = { offset: parsed.offset, length: parsed.length };
      headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${head.size}`);
      headers.set("Content-Length", String(range.length));
    }
  }

  const object = await env.ARTIFACTS.get(file.objectKey, range ? { range } : undefined);

  if (!object) return siteNotFound();

  return new Response(object.body, { status: range ? 206 : 200, headers });
}

// Upload JSON is validated here before constructing ContentFile and UploadSession values.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type
async function uploadJson(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("Content-Length"));

  if (!Number.isSafeInteger(length) || length <= 0 || length > 256 * 1024)
    throw new Error("Upload metadata must be at most 256 KiB with Content-Length.");
  const body: unknown = await request.json();

  if (!isPlainObject(body)) throw new Error("Expected a JSON object.");

  return body;
}

async function routeUpload(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/api/uploads" && request.method === "POST") {
    let body: Record<string, unknown>;

    try {
      body = await uploadJson(request);
    } catch (error) {
      return json({ error: String(error) }, 400);
    }

    const id = body.id === undefined ? randomBase64Url(16) : String(body.id);

    if (!isValidId(id)) return notFound();
    const stored = body.id === undefined ? null : await readStoredMetadata(env, id);

    if (
      body.id !== undefined &&
      (!stored ||
        stored.metadata.deletedAt ||
        (stored.metadata.expiresAt && Date.parse(stored.metadata.expiresAt) <= Date.now()))
    )
      return notFound();
    const form = new FormData();
    form.set("sandbox", String(body.sandbox ?? stored?.metadata.sandbox ?? "standard"));

    if (body.attributes !== undefined) form.set("attributes", JSON.stringify(body.attributes));
    // Parse lifetime with the existing update semantics, including explicit null = never.
    let ttlSeconds: number | null | undefined;
    let attributes: ArtifactAttributes;
    let sandbox: SandboxMode;
    let review: boolean | undefined;
    let reviewMode: ReviewMode | undefined;
    let reissue: boolean;
    let sharingChange: SharingChange;
    let tagEdit: { add: string[]; remove: string[] } | null;

    try {
      ttlSeconds =
        body.ttlSeconds === undefined
          ? undefined
          : parseUpdateTtl(body.ttlSeconds === null ? "never" : String(body.ttlSeconds));
      attributes = parseArtifactAttributes(form, stored ? "ignore" : "fold");
      tagEdit = parseUploadTagEdit(body, attributes);
      const parsed = parsePublishOptions(form);

      if ("error" in parsed) throw new Error(parsed.error);
      sandbox = stored?.metadata.sandbox ?? parsed.sandbox;
      review = body.review === undefined ? undefined : parseReviewBoolean(body.review);
      reviewMode = body.reviewMode === undefined ? undefined : parseReviewMode(body.reviewMode);
      reissue = body.reissue === undefined ? false : parseReissueBoolean(body.reissue);
      sharingChange = parseSharingJson(body);
    } catch (error) {
      return json({ error: String(error) }, 400);
    }

    const sharing = sharingTransition(
      stored?.metadata ?? NEW_ARTIFACT_SHARING,
      sharingChange,
      new Date().toISOString(),
    );

    if ("error" in sharing) return json({ error: sharing.error }, 400);

    const configuredLimit = Number(env.PAGEBIN_MAX_FILE_BYTES ?? FILE_LIMIT);

    const maxFileBytes =
      Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : FILE_LIMIT;

    const files = body.files;

    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.length > FILE_COUNT_LIMIT ||
      typeof body.entrypoint !== "string" ||
      typeof body.filename !== "string" ||
      !validPath(body.filename) ||
      body.filename.includes("/")
    )
      return json({ error: "Invalid file manifest." }, 400);
    const paths = new Set<string>();
    let total = 0;
    const valid: ContentFile[] = [];

    for (const value of files) {
      if (
        !isPlainObject(value) ||
        typeof value.path !== "string" ||
        !validPath(value.path) ||
        paths.has(value.path) ||
        typeof value.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.sha256) ||
        typeof value.size !== "number" ||
        !Number.isSafeInteger(value.size) ||
        value.size < 0 ||
        value.size > maxFileBytes
      )
        return json(
          { error: "Invalid path, checksum, duplicate file, or file size limit exceeded." },
          400,
        );
      paths.add(value.path);
      total += value.size;
      valid.push({
        path: value.path,
        sha256: value.sha256,
        size: value.size,
        contentType: contentType(value.path),
      });
    }

    if (total > BUNDLE_LIMIT || !paths.has(body.entrypoint))
      return json({ error: "Bundle exceeds 250 MiB or entrypoint is missing." }, 400);

    const entrypointKind = contentKind(contentType(body.entrypoint));
    const media = isMediaKind(entrypointKind);
    const effectiveReview = media ? false : review;

    const reviewChangeResponse = reviewChangeError(
      stored?.metadata ?? { sandbox, reviewMode: "owner", review: !media },
      media && reviewMode === "shared" ? true : effectiveReview,
      reviewMode,
      reissue || sharing.revokesLink,
      entrypointKind === "document",
    );

    if (reviewChangeResponse) return reviewChangeResponse;
    const sessionId = randomBase64Url(16);
    const existing = stored?.metadata.versions.flatMap((v) => v.manifest?.files ?? []) ?? [];
    const uploadFiles: StoredFile[] = [];
    const missing: string[] = [];

    for (const file of valid) {
      const reuse = existing.find((f) => f.sha256 === file.sha256 && f.size === file.size);
      const reusable = reuse && (await env.ARTIFACTS.head(reuse.objectKey));

      const objectKey = reusable
        ? reuse.objectKey
        : `artifacts/${id}/content/${sessionId}-${uploadFiles.length}`;

      if (!reusable) missing.push(file.path);
      uploadFiles.push({ ...file, objectKey });
    }

    const session: UploadSession = {
      id,
      baseEtag: stored?.etag ?? null,
      filename: body.filename,
      expiresAt: Date.now() + 30 * 60 * 1000,
      manifest: {
        entrypoint: body.entrypoint,
        files: uploadFiles,
        sha256: await sha256Hex(manifestSource(body.entrypoint, valid)),
      },
      sandbox,
      review: effectiveReview,
      ...(reviewMode === undefined ? {} : { reviewMode }),
      ...(reissue ? { reissue } : {}),
      ttlSeconds,
      sharing: sharingChange,
      attributes,
      ...(tagEdit ? { tagEdit } : {}),
    };

    await env.ARTIFACTS.put(sessionKey(id, sessionId), JSON.stringify(session));

    return json({ id, sessionId, missing }, 201);
  }

  const match = /^\/api\/uploads\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/(file|commit)$/.exec(
    url.pathname,
  );

  if (!match) return notFound();
  const [, id, sessionId, action] = match;
  const object = await env.ARTIFACTS.get(sessionKey(id!, sessionId!));

  if (!object) return notFound();
  // SAFETY: Only routeUpload writes this private session key, after validating its manifest and options.
  const session = JSON.parse(await object.text()) as UploadSession;

  if (session.expiresAt <= Date.now()) return json({ error: "Upload session expired." }, 410);

  if (action === "file" && request.method === "PUT") {
    const file = session.manifest.files.find((f) => f.path === url.searchParams.get("path"));

    if (!file || !file.objectKey.startsWith(`artifacts/${id}/content/${sessionId}-`))
      return notFound();

    if (request.headers.get("Content-Length") !== String(file.size))
      return json({ error: "Content-Length must match the manifest." }, 400);

    // R2 validates the checksum while consuming the stream, without buffering it in the Worker.
    try {
      await env.ARTIFACTS.put(file.objectKey, request.body ?? new Uint8Array(), {
        sha256: file.sha256,
        httpMetadata: { contentType: file.contentType },
      });
    } catch {
      return json({ error: "File upload failed or checksum did not match. Retry this file." }, 400);
    }

    return json({ uploaded: true });
  }

  if (action !== "commit" || request.method !== "POST") return notFound();
  const stored = await readStoredMetadata(env, id!);

  if (
    (stored?.etag ?? null) !== session.baseEtag ||
    stored?.metadata.deletedAt ||
    (stored?.metadata.expiresAt && Date.parse(stored.metadata.expiresAt) <= Date.now())
  )
    return conflict();

  const entrypointKind = contentKind(contentType(session.manifest.entrypoint));
  const media = isMediaKind(entrypointKind);

  for (const file of session.manifest.files) {
    const uploaded = await env.ARTIFACTS.head(file.objectKey);

    if (!uploaded || uploaded.size !== file.size)
      return json({ error: `Missing file: ${file.path}` }, 409);
  }

  const commitSharing = sharingTransition(
    stored?.metadata ?? NEW_ARTIFACT_SHARING,
    session.sharing ?? {},
    new Date().toISOString(),
  );

  if ("error" in commitSharing) return json({ error: commitSharing.error }, 400);

  const reissue = session.reissue === true || commitSharing.revokesLink;
  const effectiveReview = media ? false : session.review;

  const reviewChangeResponse = reviewChangeError(
    stored?.metadata ?? { sandbox: session.sandbox, reviewMode: "owner", review: !media },
    media && session.reviewMode === "shared" ? true : effectiveReview,
    session.reviewMode,
    reissue,
    entrypointKind === "document",
  );

  if (reviewChangeResponse) return reviewChangeResponse;

  const now = new Date().toISOString();
  const previous = stored?.metadata;
  const current = previous ? artifactHead(previous) : null;

  const merged = mergeAttributesWithTagEdit(
    previous?.attributes,
    session.attributes,
    session.tagEdit ?? null,
  );

  if (!merged.ok) return json({ error: merged.error }, 400);

  const same =
    previous?.contentSha256 === session.manifest.sha256 &&
    current?.manifest?.sha256 === session.manifest.sha256;

  if (
    same &&
    previous &&
    (!media || (!previous.review && previous.versions.length === 1 && current?.version === 1)) &&
    session.filename === previous.filename &&
    session.ttlSeconds === undefined &&
    (session.review === undefined || (media && !previous.review)) &&
    session.reviewMode === undefined &&
    !reissue &&
    !commitSharing.changed &&
    JSON.stringify(merged.attributes) === JSON.stringify(previous.attributes)
  ) {
    await env.ARTIFACTS.delete(sessionKey(id!, sessionId!));

    return json({
      ...updatePayload(previous),
      entrypoint: session.manifest.entrypoint,
      files: session.manifest.files.map(({ path, contentType, size, sha256 }) => ({
        path,
        contentType,
        size,
        sha256,
      })),
    });
  }

  const version = media
    ? 1
    : same
      ? current!.version
      : (previous?.versions.at(-1)?.version ?? 0) + 1;

  const contentKey = same
    ? current!.contentKey
    : `artifacts/${id}/content/manifest-${sessionId}.json`;

  const size = session.manifest.files.reduce((sum, file) => sum + file.size, 0);

  const entry: ArtifactVersion = {
    version,
    contentKey,
    contentSha256: session.manifest.sha256,
    size,
    createdAt: now,
    filename: session.filename,
    manifest: session.manifest,
  };

  const rotation = previous && reissue ? await rotateViewerToken(env, id!) : null;
  const token = previous ? (rotation?.token ?? null) : randomBase64Url(32);

  const metadata: ArtifactMetadata = {
    ...(previous
      ? withViewerToken(previous, rotation)
      : {
          id: id!,
          tokenHash: await sha256Hex(token!),
          createdAt: now,
          encryptedToken: (await encryptViewerToken(env, id!, token!)) ?? undefined,
        }),
    filename: session.filename,
    updatedAt: now,
    expiresAt: updatedExpiration(previous?.expiresAt ?? null, session.ttlSeconds, now),
    sandbox: session.sandbox,
    review: media ? false : (session.review ?? previous?.review ?? true),
    reviewMode: session.reviewMode ?? previous?.reviewMode ?? "owner",
    ...commitSharing.sharing,
    size,
    revision: (previous?.revision ?? 0) + 1,
    contentKey,
    contentSha256: session.manifest.sha256,
    currentVersion: version,
    versions: media
      ? [entry]
      : same
        ? previous!.versions
        : appendArtifactVersion(previous?.versions ?? [], entry),
    attributes: merged.attributes,
  };

  if (!same) await env.ARTIFACTS.put(contentKey, JSON.stringify(session.manifest));

  const written = await env.ARTIFACTS.put(metadataKey(id!), JSON.stringify(metadata), {
    onlyIf: stored ? { etagMatches: stored.etag } : { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
  });

  if (!written) return conflict();

  if (!same && media && previous) {
    await env.ARTIFACTS.delete(thumbnailKey(id!)).catch(() => undefined);
  }

  await indexDashboardUpdate(env, metadata, previous);
  await env.ARTIFACTS.delete(sessionKey(id!, sessionId!));
  const viewerUrl = token ? `${publicOrigin(request, env)}/p/${id}/${token}` : null;

  const rawUrl = token
    ? `${publicOrigin(request, env)}${manifestRawPath(id!, token, entry)}`
    : null;

  return json(
    {
      ...updatePayload(metadata),
      ...(viewerUrl
        ? { url: viewerUrl, rawUrl, downloadUrl: rawUrl!.replace("/raw/", "/download/") }
        : {}),
      entrypoint: session.manifest.entrypoint,
      files: session.manifest.files.map(({ path, contentType, size, sha256 }) => ({
        path,
        contentType,
        size,
        sha256,
      })),
    },
    previous ? 200 : 201,
  );
}

// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type
