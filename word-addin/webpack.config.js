/* eslint-disable @typescript-eslint/no-var-requires */
const path = require("path");
// Release identity shared with the web app and its Next build config.
const { releaseName, resolveBuildIdentity } = require(
  path.resolve(__dirname, "..", "packages", "client", "src", "releaseName.cjs"),
);
const fs = require("fs");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const webpack = require("webpack");

// The packages shared with the web app (packages/*). Each is consumed by its
// name only; tsconfig.json maps the same names for type-checking.
const sharedPackage = (name) =>
  path.resolve(__dirname, "..", "packages", name, "src", "index.ts");

module.exports = async (_env, options) => {
  const isDev = options.mode !== "production";

  // npm and webpack do not read .env files themselves. Load the add-in's
  // local development configuration here so `npm run dev`, `bun dev`, and
  // `npm start` all receive the same values without a shell-specific `source`
  // step. Node's loader preserves variables already supplied by the shell, so
  // explicit CI/deployment overrides continue to win.
  const localEnvPath = path.join(__dirname, ".env");
  if (isDev && fs.existsSync(localEnvPath)) {
    if (typeof process.loadEnvFile !== "function") {
      throw new Error(
        "The Word add-in requires Node.js 22 or newer to load word-addin/.env.",
      );
    }
    process.loadEnvFile(localEnvPath);
  }

  // The version and commit the bundle is stamped with: the build arguments
  // when given, else the checked-in VERSION file and the build platform's
  // commit or the checkout's HEAD (packages/client/src/releaseName.cjs).
  const identity = resolveBuildIdentity({
    ...process.env,
    MIKE_VERSION: process.env.REACT_APP_MIKE_VERSION || process.env.MIKE_VERSION,
    GIT_SHA: process.env.REACT_APP_GIT_SHA || process.env.GIT_SHA,
  });
  // EnvironmentPlugin prefers a variable that is set, even to "" (the
  // Dockerfile sets both), over its default, so the identity goes there.
  process.env.REACT_APP_MIKE_VERSION = identity.version;
  process.env.REACT_APP_GIT_SHA = identity.gitSha;

  if (!isDev) {
    // Dev fork: no Supabase URL/key — sign-in is Entra (MSAL) and its tenant /
    // client / scope come from the backend's GET /config at runtime.
    const required = ["REACT_APP_API_BASE_URL"];
    const missing = required.filter((name) => !process.env[name]?.trim());
    if (missing.length > 0) {
      throw new Error(
        `Production Word build is missing: ${missing.join(", ")}`,
      );
    }
    const apiBase = process.env.REACT_APP_API_BASE_URL || "/api";
    if (!apiBase.startsWith("/")) {
      throw new Error(
        "Production REACT_APP_API_BASE_URL must be same-origin (for example /api) so HttpOnly auth cookies work in every Word host.",
      );
    }
  }

  /** @type {import('webpack-dev-server').Configuration} */
  const devServerConfig = {
    port: 3200,
    hot: true,
    // compress defaults to true, and the gzip middleware buffers
    // text/event-stream bodies until the response ends — which turns the /chat
    // SSE proxy into one giant blob delivered only when generation finishes.
    // Disable it so streamed tokens reach the task pane as they arrive.
    compress: false,
    headers: {
      "Access-Control-Allow-Origin": "*",
    },
    static: [
      {
        directory: path.join(__dirname, "assets"),
        publicPath: "/assets",
      },
    ],
  };

  if (isDev) {
    // Dev-only: self-signed HTTPS cert for the webpack-dev-server on
    // localhost:3200. office-addin-dev-certs installs its CA into the OS
    // keychain, which pops an admin prompt — impossible to approve in
    // automated/headless environments. DEV_HTTPS_CERT/DEV_HTTPS_KEY serve
    // existing cert files directly instead (the driving browser must then
    // tolerate the untrusted cert, e.g. --ignore-certificate-errors).
    if (process.env.DEV_HTTPS_CERT && process.env.DEV_HTTPS_KEY) {
      const fs = require("fs");
      devServerConfig.server = {
        type: "https",
        options: {
          cert: fs.readFileSync(process.env.DEV_HTTPS_CERT),
          key: fs.readFileSync(process.env.DEV_HTTPS_KEY),
        },
      };
    } else {
      // Required lazily so production builds (`--mode production`) don't
      // depend on this dev-only package at all.
      const { getHttpsServerOptions } = require("office-addin-dev-certs");
      const httpsOptions = await getHttpsServerOptions();
      devServerConfig.server = { type: "https", options: httpsOptions };
    }

    // Word loads the task pane over HTTPS, and its WebView blocks "mixed content"
    // (HTTP requests from an HTTPS page). The local Mike API only serves HTTP,
    // so calling it directly fails with "Load failed". Proxy it through this
    // HTTPS dev server instead, so the pane makes only same-origin HTTPS calls
    // (REACT_APP_API_BASE_URL=https://localhost:3000) that webpack forwards to
    // the local HTTP backend server-side. The target is overridable so the
    // proxy tracks whatever port the backend is actually on.
    // Dev fork: the backend mounts its routers under /api and serves the
    // runtime auth config at /config, so both are forwarded unchanged (no
    // path rewrite); there is no Supabase proxy (sign-in is Entra / MSAL,
    // which talks to login.microsoftonline.com directly).
    const apiTarget = process.env.API_PROXY_TARGET || "http://localhost:3001";
    const objectStorageTarget =
      process.env.OBJECT_STORAGE_PROXY_TARGET || "http://localhost:9000";
    const objectStorageBucketName =
      process.env.OBJECT_STORAGE_BUCKET_NAME || "mike";
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(objectStorageBucketName)) {
      throw new Error("OBJECT_STORAGE_BUCKET_NAME is not a valid bucket name");
    }
    devServerConfig.proxy = [
      {
        context: ["/api", "/config"],
        target: apiTarget,
        changeOrigin: true,
        secure: false,
      },
      {
        // A local signed URL can use https://localhost:3200 as its public
        // endpoint. Keep the original Host header so it still matches the
        // SigV4 signature while webpack forwards the bytes to local storage.
        context: [`/${objectStorageBucketName}`],
        target: objectStorageTarget,
        changeOrigin: false,
        secure: false,
      },
    ];
  }

  // Optional source-map upload so Sentry shows readable stack traces for
  // the minified production bundle. Only when the three upload settings are
  // present: maps are generated as hidden (no sourceMappingURL comment),
  // sent to Sentry, then deleted so they never ship in dist/.
  const sentryUploadConfigured =
    !isDev &&
    !!process.env.SENTRY_AUTH_TOKEN &&
    !!process.env.SENTRY_ORG &&
    !!process.env.SENTRY_PROJECT;
  const sentryPlugins = sentryUploadConfigured
    ? [
        require("@sentry/webpack-plugin").sentryWebpackPlugin({
          org: process.env.SENTRY_ORG,
          project: process.env.SENTRY_PROJECT,
          authToken: process.env.SENTRY_AUTH_TOKEN,
          // The same string the pane tags events with (errorReporting.ts),
          // from the same build arguments, so the maps land on that release.
          // Dev's pane reads no REACT_APP_SENTRY_RELEASE override, so neither
          // does the upload (sync-log: 3bcac35a).
          release: {
            name: releaseName(
              undefined,
              identity.version,
              identity.gitSha,
            ),
          },
          telemetry: false,
          sourcemaps: {
            filesToDeleteAfterUpload: ["dist/**/*.map"],
          },
        }),
      ]
    : [];

  /** @type {import('webpack').Configuration} */
  const config = {
    // Keep readable stack traces locally without publishing application source
    // and embedded source content in production artifacts.
    devtool: isDev
      ? "source-map"
      : sentryUploadConfigured
        ? "hidden-source-map"
        : false,
    entry: {
      taskpane: "./src/taskpane/index.tsx",
      commands: "./src/commands/commands.ts",
      "oauth-dialog": "./src/oauth-dialog/index.ts",
    },
    output: {
      path: path.resolve(__dirname, "dist"),
      filename: isDev ? "[name].js" : "[name].[contenthash:8].js",
      chunkFilename: isDev ? "[id].js" : "[id].[contenthash:8].js",
      clean: true,
    },
    resolve: {
      extensions: [".ts", ".tsx", ".js", ".jsx"],
      // Upstream divergence (sync-log: 54b6b3a1): upstream searches the
      // nearest node_modules first so its npm-hoisted Sentry build plugin and
      // runtime SDK can use different versions. Dev's build plugin (adopted
      // with 3bcac35a) is required from the add-in's own pnpm install, which
      // keeps each package's deps nested, so the add-in's
      // node_modules stays first: the shared packages (packages/ui and
      // packages/client, which have no node_modules) then bundle the
      // add-in's single copy of clsx, Radix, Sentry, etc.
      modules: [path.resolve(__dirname, "node_modules"), "node_modules"],
      alias: {
        // Cross-app source files must use the add-in's React runtime so the
        // bundle never picks up a second copy from frontend/node_modules.
        "react$": require.resolve("react"),
        "react/jsx-runtime$": require.resolve("react/jsx-runtime"),
        "react-dom$": require.resolve("react-dom"),
        "lucide-react$": require.resolve("lucide-react"),
        // The frontend's public icon set is canonical. Webpack imports those
        // same SVGs and emits content-hashed copies for the add-in bundle.
        "@icons": path.resolve(__dirname, "..", "frontend", "public", "icons"),
        // Shared UI primitives and the framework-free client behavior behind
        // them (error presentation, the model catalog, uploads, excerpts,
        // Sentry hygiene): one implementation for the web app and the add-in.
        "@mike/ui": sharedPackage("ui"),
        "@mike/client": sharedPackage("client"),
      },
    },
    module: {
      rules: [
        {
          test: /\.tsx?$/,
          // Type-checking is done separately via `tsc --noEmit`.
          use: {
            loader: "ts-loader",
            options: { transpileOnly: true },
          },
          exclude: /node_modules/,
        },
        {
          test: /\.css$/,
          use: ["style-loader", "css-loader", "postcss-loader"],
        },
        {
          test: /\.svg$/i,
          type: "asset/resource",
          generator: {
            filename: "icons/[name].[contenthash][ext]",
          },
        },
      ],
    },
    plugins: [
      new HtmlWebpackPlugin({
        filename: "taskpane.html",
        template: "./src/taskpane/index.html",
        chunks: ["taskpane"],
      }),
      new HtmlWebpackPlugin({
        filename: "commands.html",
        template: "./src/commands/commands.html",
        chunks: ["commands"],
      }),
      new HtmlWebpackPlugin({
        filename: "oauth-dialog.html",
        template: "./src/oauth-dialog/index.html",
        chunks: ["oauth-dialog"],
      }),
      // Expose env vars to the bundle so TypeScript process.env calls compile
      new webpack.EnvironmentPlugin({
        // Backend ORIGIN (no /api suffix) — same meaning as the web
        // frontend's NEXT_PUBLIC_API_BASE_URL.
        // Upstream divergence (sync-log: 148635e3): same-origin /api and
        // /config retain the Entra runtime configuration boundary.
        REACT_APP_API_BASE_URL: isDev ? "" : undefined,
        // Public Supabase values are only used when runtime /config selects
        // the Supabase provider. Entra/local paths never construct this client.
        REACT_APP_SUPABASE_URL: "",
        REACT_APP_SUPABASE_ANON_KEY: "",
        REACT_APP_DEFAULT_MODEL: "gemini-3-flash-preview",
        // The Mike web app origin — the task pane links here (e.g. the
        // account/api-keys page); it never fetches from it.
        REACT_APP_WEB_APP_URL: isDev
          ? process.env.REACT_APP_WEB_APP_URL || "http://localhost:3000"
          : "",
        // Release identity (sync-log: 3bcac35a; upstream 4cb9ff70 resolution:
        // identity.version/gitSha fall back to /VERSION and the platform or
        // checkout commit when no build arguments are given). The DSN stays
        // runtime (/config); only the build's version and commit are baked, so
        // the pane tags events with the release its maps were uploaded under.
        REACT_APP_GIT_SHA: identity.gitSha,
        REACT_APP_MIKE_VERSION: identity.version,
      }),
      ...sentryPlugins,
    ],
    devServer: devServerConfig,
  };

  return config;
};
