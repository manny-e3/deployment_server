// Turns a target into the bash script the worker sends to `bash -l -s` on the server.
// Every value from the database goes through shellQuote(); nothing is ever joined into the
// SSH command line itself. Pre- and post-deploy commands are admin-written by design.

/** Wraps a value in single quotes, safely: it's'  ->  'it'\''s' */
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** One line of a .env file, double-quoted so any value round-trips through dotenv. */
const envLine = (key, value) =>
  `${key}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\\"').replace(/\n/g, '\\n')}"`;

/** Normalize Windows/MSYS2 path translation pitfalls (e.g. C:\wamp64 -> /c/wamp64, /wamp64 -> /c/wamp64) */
function normalizeDeploymentPath(rawPath) {
  if (!rawPath) return rawPath;
  let p = String(rawPath).trim().replace(/\\/g, '/');
  // Handle Windows drive letters like C:/... -> /c/...
  if (/^[A-Za-z]:\//.test(p)) {
    const drive = p[0].toLowerCase();
    p = `/${drive}${p.slice(2)}`;
  }
  // In Git Bash / MSYS2 on Windows, leading / resolves to C:\Program Files\Git.
  // Paths starting with standard Windows root folders without a drive letter (/wamp64, /wamp, /xampp, etc.)
  // must be mapped to /c/ so git clones into the actual C:\ root drive.
  if (/^\/(wamp64|wamp|xampp|laragon|inetpub|Users|Program Files|Windows)/i.test(p)) {
    p = `/c${p}`;
  }
  return p;
}

/**
 * Marker lines the worker reads and hides from the visible log:
 *   __PID__ <pid>            the script's own process id, used to stop it on cancel
 *   __STEP__ <name>          shown as a SYSTEM line
 *   __PREV__ <sha|none>      the commit before this deploy
 *   __COMMIT__ <sha> <msg>   the commit after it
 */
function decodeScript(val) {
  if (typeof val === 'string' && val.startsWith('base64:')) {
    try {
      return Buffer.from(val.slice(7), 'base64').toString('utf8');
    } catch {
      return val;
    }
  }
  return val || '';
}

/**
 * deployKeyFile: remote path of the project's deploy key, already written by the deploy job (see
 * utils/deployKey.js). When set, git fetches over SSH with that key only, and the file is deleted as
 * soon as the code is checked out (and on any exit).
 */
function buildScript({ repoUrl, branch, path, sha, envVars = {}, preDeploy = '', postDeploy = '', healthCheckUrl = '', deployKeyFile = '' }) {
  const normalizedPath = normalizeDeploymentPath(path);
  const cleanPreDeploy = decodeScript(preDeploy);
  const cleanPostDeploy = decodeScript(postDeploy);
  let isRootByUrl = 0;
  if (healthCheckUrl) {
    try {
      const u = new URL(healthCheckUrl);
      if (u.pathname === '/' || u.pathname === '') {
        isRootByUrl = 1;
      }
    } catch (_) {}
  }
  const lines = [
    'set -euo pipefail',
    'echo "__PID__ $$"',
    '# Detect Windows OS early so it is always bound for all hooks, scripts, and commands',
    'IS_WIN=0',
    'case "$(uname -s 2>/dev/null || echo Windows)" in',
    '  MINGW*|MSYS*|CYGWIN*|*Windows*) IS_WIN=1 ;;',
    '  *) [ -d "/c/xampp" ] || [ -d "/c/wamp64" ] || [ -d "/c/wamp" ] || [ -d "/c/laragon" ] && IS_WIN=1 || true ;;',
    'esac',
    'export IS_WIN',
    'export CI=1',
    'export COMPOSER_NO_INTERACTION=1',
    'export DEBIAN_FRONTEND=noninteractive',
    'export GIT_TERMINAL_PROMPT=0',
    'export GCM_INTERACTIVE=never',
    'export GIT_ASKPASS=""',
    'export MSYS_NO_PATHCONV=1',
    'export MSYS2_ARG_CONV_EXCL="*"',
    'export PATH="/c/Program Files/nodejs:/c/Program Files/Git/cmd:/c/Program Files/Git/bin:$PATH"',
    '# Auto-discover PHP across WAMP, XAMPP, Laragon, and Windows Program Files (prefer newest version)',
    'while IFS= read -r p; do',
    '  if [ -d "$p" ] && [ -x "$p/php.exe" ]; then',
    '    export PATH="$p:/c/ProgramData/ComposerSetup/bin:$PATH"',
    '    break',
    '  fi',
    'done < <(ls -d /c/xampp/php /c/laragon/bin/php/php* /c/wamp64/bin/php/php* /c/wamp/bin/php/php* "/c/Program Files/PHP"* 2>/dev/null | sort -Vr 2>/dev/null || true)',
    '# Auto-discover Node.js & npm across Hostinger, CloudLinux, cPanel, NVM, and Linux VPS (prefer Node 22 or 20)',
    'for p in /opt/alt/alt-nodejs22/root/usr/bin /opt/alt/alt-nodejs20/root/usr/bin /opt/cpanel/ea-nodejs22/bin /opt/cpanel/ea-nodejs20/bin; do',
    '  if [ -d "$p" ]; then',
    '    export PATH="$p:$PATH"',
    '    break',
    '  fi',
    'done',
    'for p in "$HOME/.local/bin" /usr/local/bin; do [ -d "$p" ] && export PATH="$p:$PATH"; done',
    'if [ -d "$HOME/.nvm" ]; then',
    '  export NVM_DIR="$HOME/.nvm"',
    '  if [ -s "$NVM_DIR/nvm.sh" ]; then',
    '    . "$NVM_DIR/nvm.sh" 2>/dev/null || true',
    '    nvm use 22 2>/dev/null || nvm use 20 2>/dev/null || true',
    '  fi',
    'fi',
    'export RAYON_NUM_THREADS=1',
    'export ROLLDOWN_WORKERS=1',
    'export UV_THREADPOOL_SIZE=1',
    'export NODE_OPTIONS="--max-old-space-size=512"',
    `REPO=${shellQuote(repoUrl)}; BRANCH=${shellQuote(branch)}; DIR=${shellQuote(normalizedPath)}; SHA=${shellQuote(sha ?? '')}`,
    '',
    'echo "__STEP__ Fetching $BRANCH"',
    ...(deployKeyFile
      ? [
          `KEYFILE="${deployKeyFile}"`,
          'trap \'rm -f "$KEYFILE" 2>/dev/null || true\' EXIT',
          'export GIT_SSH_COMMAND="ssh -i \\"$KEYFILE\\" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new"',
          'echo "Using the project\'s deploy key"',
        ]
      : []),
    'mkdir -p "$DIR"',
    'cd "$DIR"',
    'unset GIT_DIR GIT_WORK_TREE 2>/dev/null || true',
    'git config --global --add safe.directory "$DIR" 2>/dev/null || true',
    // Clean up any stale index locks left by interrupted/canceled previous deployments
    'rm -f .git/index.lock .git/shallow.lock 2>/dev/null || true',
    // Verify valid git directory exists specifically in $DIR; if missing or corrupted, initialize it cleanly
    'if [ -d ".git" ] && git rev-parse --verify HEAD >/dev/null 2>&1 && git cat-file -e HEAD >/dev/null 2>&1; then',
    '  echo "__PREV__ $(git rev-parse HEAD 2>/dev/null || echo none)"',
    'else',
    '  echo "__PREV__ none"',
    '  rm -rf .git',
    '  git init -q',
    'fi',
    'git remote remove origin 2>/dev/null || true',
    'git remote add origin "$REPO"',
    'if ! git -c credential.helper= fetch --prune origin "$BRANCH"; then',
    '  echo "Fetch failed with existing repo; purging corrupted .git for a clean fetch..."',
    '  rm -rf .git',
    '  git init -q',
    '  git remote remove origin 2>/dev/null || true',
    '  git remote add origin "$REPO"',
    '  git -c credential.helper= fetch --prune origin "$BRANCH"',
    'fi',
    'git checkout -f -q -B "$BRANCH" FETCH_HEAD',
    'if [ -n "$SHA" ]; then git reset --hard "$SHA"; else git reset --hard FETCH_HEAD; fi',
    'echo "__COMMIT__ $(git rev-parse HEAD) $(git log -1 --pretty=%s)"',
    // The key is only for the fetch: gone before any project command runs.
    ...(deployKeyFile ? ['unset GIT_SSH_COMMAND', 'rm -f "$KEYFILE" 2>/dev/null || true'] : []),
  ];

  // Written base64-encoded so the values never appear in the script or the log.
  // Auto-bridge common backend URL variable names for Vite, React, Vue, and Next.js
  const effectiveEnvVars = { ...envVars };
  if (effectiveEnvVars.VITE_API_LINK && /_api\/?$/i.test(effectiveEnvVars.VITE_API_LINK)) {
    effectiveEnvVars.VITE_API_LINK = effectiveEnvVars.VITE_API_LINK.replace(/\/?$/, '/api/');
  }
  const detectedBackendUrl = effectiveEnvVars.BACKEND_URL || effectiveEnvVars.API_URL || effectiveEnvVars.SERVER_URL;
  if (detectedBackendUrl) {
    if (!effectiveEnvVars.VITE_API_URL) effectiveEnvVars.VITE_API_URL = detectedBackendUrl;
    if (!effectiveEnvVars.VITE_BACKEND_URL) effectiveEnvVars.VITE_BACKEND_URL = detectedBackendUrl;
    if (!effectiveEnvVars.REACT_APP_API_URL) effectiveEnvVars.REACT_APP_API_URL = detectedBackendUrl;
    if (!effectiveEnvVars.NEXT_PUBLIC_API_URL) effectiveEnvVars.NEXT_PUBLIC_API_URL = detectedBackendUrl;
  }
  const detectedViteUrl = effectiveEnvVars.VITE_API_URL || effectiveEnvVars.VITE_BACKEND_URL;
  if (detectedViteUrl && !effectiveEnvVars.BACKEND_URL) {
    effectiveEnvVars.BACKEND_URL = detectedViteUrl;
  }

  const keys = Object.keys(effectiveEnvVars).sort();
  if (keys.length) {
    const content = `${keys.map((k) => envLine(k, effectiveEnvVars[k])).join('\n')}\n`;
    lines.push(
      '',
      'echo "__STEP__ Writing .env"',
      'umask 077',
      `printf '%s' ${shellQuote(Buffer.from(content).toString('base64'))} | base64 -d > .env`,
      'umask 022',
    );
  }

  // Pre-build SPA root vs subdirectory routing normalization (Linux & Windows)
  lines.push(
    '',
    'DIR_BASENAME=$(basename "$DIR")',
    `IS_ROOT_WEB_DIR=${isRootByUrl}`,
    'if [ "$IS_ROOT_WEB_DIR" -eq 0 ]; then',
    '  case "$DIR" in',
    '    */domains/*/public_html/*|*/domains/*/public_html|/home/*/*.*|*/home/*/*.*) IS_ROOT_WEB_DIR=1 ;;',
    '  esac',
    'fi',
    'if [ "$IS_ROOT_WEB_DIR" -eq 0 ]; then',
    '  case "$DIR_BASENAME" in',
    '    public_html|html|www|public|htdocs|web|*.*) IS_ROOT_WEB_DIR=1 ;;',
    '  esac',
    'fi',
    '',
    'if [ "$IS_ROOT_WEB_DIR" -eq 1 ]; then',
    '  # Domain root deployment: remove any subdirectory router base overrides from .env files',
    '  sed -i -E \'/^[[:space:]]*VITE_ROUTER_BASE[[:space:]]*=/d\' "$DIR/.env" "$DIR/.env.production" "$DIR/.env.local" 2>/dev/null || true',
    'fi',
  );

  // Pre-deploy hook runs after checkout and .env write
  if (cleanPreDeploy.trim()) lines.push('', 'echo "__STEP__ Pre-deploy commands"', cleanPreDeploy);

  // --------------------------------------------------------------------------
  // Framework & Environment Auto-Detection & Guardrails (Run BEFORE post-deploy)
  // --------------------------------------------------------------------------
  lines.push(
    '',
    '# -------------------------------------------------------------',
    '# Universal Framework Environment & Guardrails',
    '# -------------------------------------------------------------',
    'IS_WIN="${IS_WIN:-0}"',
    '',
    '# Clean stale build outputs only if pre-compiled dist is not tracked in repository',
    'if [ ! -f "$DIR/dist/index.html" ]; then',
    '  git checkout -f -- index.html 2>/dev/null || true',
    '  rm -rf "$DIR/dist" "$DIR/build" 2>/dev/null || true',
    'fi',
    '',
    '# 1. Universal SPA Auto-Detection, <base href> Injection & .htaccess Routing (Linux & Windows)',
    '# Pure frontend SPA only (must not be a Laravel / PHP backend project)',
    'if [ ! -f "$DIR/artisan" ] && [ ! -f "$DIR/public/index.php" ] && [ -f "$DIR/package.json" ] && grep -qiE \'vite|react-scripts|webpack|@tailwindcss|vue\' "$DIR/package.json" && ! grep -qiE \'"start"[[:space:]]*:[[:space:]]*"node \' "$DIR/package.json" 2>/dev/null; then',
    '  # Ensure any accidental index.php is removed so Apache serves index.html',
    '  rm -f "$DIR/index.php" 2>/dev/null || true',
    '  if [ "$IS_ROOT_WEB_DIR" -eq 1 ]; then',
    '    # Domain root deployment: ensure <base href="/" /> is present in index.html',
    '    if [ -f "$DIR/index.html" ]; then',
    '      if grep -q "<base" "$DIR/index.html"; then',
    '        sed -i -E \'s/<base[^>]*>/<base href="\\/" \\/>/g\' "$DIR/index.html" 2>/dev/null || true',
    '      else',
    '        sed -i -E \'s/<head>/<head>\\n    <base href="\\/" \\/>/g\' "$DIR/index.html" 2>/dev/null || true',
    '      fi',
    '    fi',
    '    if [ ! -f "$DIR/.htaccess" ]; then',
    '      cat << \'HTACCESS_ROOT_EOF\' > "$DIR/.htaccess"',
    'Options -Indexes',
    '<IfModule mod_rewrite.c>',
    '  RewriteEngine On',
    '  RewriteBase /',
    '  # Bypass /api requests so Node.js backend handles them',
    '  RewriteRule ^api(/.*)?$ - [L]',
    '  # Block public access to private source code',
    '  RewriteRule ^(src|\\.git|node_modules|package.*\\.json|vite\\.config\\.js|\\.env.*|README\\.md) - [F,L]',
    '  # Allow direct access to existing files and directories',
    '  RewriteCond %{REQUEST_FILENAME} -f [OR]',
    '  RewriteCond %{REQUEST_FILENAME} -d',
    '  RewriteRule ^ - [L]',
    '  # Direct access to index.html',
    '  RewriteRule ^index\\.html$ - [L]',
    '  # Route all other URLs to index.html for SPA client-side routing',
    '  RewriteRule . index.html [L]',
    '</IfModule>',
    'HTACCESS_ROOT_EOF',
    '    fi',
    '  else',
    '    # Subdirectory deployment (e.g. /app-deploy, /appmanager)',
    '    if [ -f "$DIR/index.html" ]; then',
    '      if grep -q "<base" "$DIR/index.html"; then',
    '        sed -i -E \'s/<base[^>]*>/<base href="\\/\'"$DIR_BASENAME"\'\\/" \\/>/g\' "$DIR/index.html" 2>/dev/null || true',
    '      else',
    '        sed -i -E \'s/<head>/<head>\\n    <base href="\\/\'"$DIR_BASENAME"\'\\/" \\/>/g\' "$DIR/index.html" 2>/dev/null || true',
    '      fi',
    '    fi',
    '    if [ ! -f "$DIR/.htaccess" ]; then',
    '      cat << HTACCESS_SPA_EOF > "$DIR/.htaccess"',
    'Options -Indexes',
    '<IfModule mod_rewrite.c>',
    '  RewriteEngine On',
    '  RewriteBase /${DIR_BASENAME}/',
    '  # Block public access to private source code',
    '  RewriteRule ^(src|\\.git|node_modules|package.*\\.json|vite\\.config\\.js|\\.env.*|README\\.md) - [F,L]',
    '  # Allow direct access to existing files and directories',
    '  RewriteCond %{REQUEST_FILENAME} -f [OR]',
    '  RewriteCond %{REQUEST_FILENAME} -d',
    '  RewriteRule ^ - [L]',
    '  # Direct access to index.html',
    '  RewriteRule ^index\\.html$ - [L]',
    '  # Route all other URLs to index.html for SPA client-side routing',
    '  RewriteRule . index.html [L]',
    '</IfModule>',
    'HTACCESS_SPA_EOF',
    '    fi',
    '  fi',
    '  # Set permissions for LiteSpeed / Apache',
    '  chmod 755 "$DIR" 2>/dev/null || true',
    '  chmod 644 "$DIR/.htaccess" "$DIR/index.html" 2>/dev/null || true',
    '  [ -d "$DIR/assets" ] && chmod 755 "$DIR/assets" && chmod 644 "$DIR/assets/"* 2>/dev/null || true',
    'fi',
    '',
    '# 2. Universal Laravel / PHP Auto-Detection, Dependencies, Permissions, Routing & Alias',
    'if [ -f "$DIR/artisan" ] || ( [ -f "$DIR/composer.json" ] && grep -qiE \'"laravel/framework"\' "$DIR/composer.json" 2>/dev/null ); then',
    '  echo "__STEP__ Configuring Laravel Environment & Guardrails"',
    '',
    '  # Auto-discover PHP across Windows (WAMP, XAMPP, Laragon, Program Files; prefer newest version)',
    '  if [ "${IS_WIN:-0}" -eq 1 ]; then',
    '    while IFS= read -r php_candidate; do',
    '      if [ -d "$php_candidate" ] && [ -x "$php_candidate/php.exe" ]; then',
    '        export PATH="$php_candidate:/c/ProgramData/ComposerSetup/bin:$PATH"',
    '        break',
    '      fi',
    '    done < <(ls -d /c/xampp/php /c/laragon/bin/php/php* /c/wamp64/bin/php/php* /c/wamp/bin/php/php* "/c/Program Files/PHP"* 2>/dev/null | sort -Vr 2>/dev/null || true)',
    '  fi',
    '',
    '  # Ensure all Laravel runtime storage and cache directories exist with full permissions',
    '  mkdir -p "$DIR/storage/framework/sessions" \\',
    '           "$DIR/storage/framework/views" \\',
    '           "$DIR/storage/framework/cache/data" \\',
    '           "$DIR/storage/logs" \\',
    '           "$DIR/storage/app/public" \\',
    '           "$DIR/bootstrap/cache" 2>/dev/null || true',
    '  chmod -R 777 "$DIR/storage" "$DIR/bootstrap/cache" 2>/dev/null || true',
    '',
    '  # Install/update Composer dependencies whenever composer.json is present',
    '  if [ -f "$DIR/composer.json" ]; then',
    '    echo "__STEP__ Installing Composer Dependencies"',
    '    COMPOSER_CMD=""',
    '    if command -v composer.bat >/dev/null 2>&1; then',
    '      COMPOSER_CMD="composer.bat"',
    '    elif [ -f "/c/ProgramData/ComposerSetup/bin/composer.bat" ]; then',
    '      COMPOSER_CMD="/c/ProgramData/ComposerSetup/bin/composer.bat"',
    '    elif command -v composer >/dev/null 2>&1; then',
    '      COMPOSER_CMD="composer"',
    '    elif [ -f "/c/ProgramData/ComposerSetup/bin/composer" ]; then',
    '      COMPOSER_CMD="/c/ProgramData/ComposerSetup/bin/composer"',
    '    elif [ -f "/c/ProgramData/ComposerSetup/bin/composer.phar" ]; then',
    '      COMPOSER_CMD="php /c/ProgramData/ComposerSetup/bin/composer.phar"',
    '    elif [ -f "$DIR/composer.phar" ]; then',
    '      COMPOSER_CMD="php $DIR/composer.phar"',
    '    else',
    '      echo "Downloading composer.phar..."',
    '      php -r "copy(\'https://getcomposer.org/composer-stable.phar\', \'$DIR/composer.phar\');" 2>/dev/null || true',
    '      if [ -f "$DIR/composer.phar" ]; then',
    '        COMPOSER_CMD="php $DIR/composer.phar"',
    '      fi',
    '    fi',
    '',
    '    if [ -n "$COMPOSER_CMD" ]; then',
    '      echo "Running $COMPOSER_CMD install..."',
    '      (cd "$DIR" && $COMPOSER_CMD install --no-interaction --prefer-dist --optimize-autoloader --no-dev < /dev/null)',
    '    else',
    '      echo "Error: Composer binary not found on server." >&2',
    '      exit 1',
    '    fi',
    '  fi',
    '',
    '  # Ensure .env exists from .env.example if missing',
    '  if [ ! -f "$DIR/.env" ] && [ -f "$DIR/.env.example" ]; then',
    '    cp -f "$DIR/.env.example" "$DIR/.env"',
    '  fi',
    '',
    '  # Ensure APP_KEY exists and has a valid value',
    '  if [ -f "$DIR/.env" ]; then',
    '    if ! grep -qE \'^[[:space:]]*APP_KEY=base64:\' "$DIR/.env"; then',
    '      echo "Generating Laravel APP_KEY..."',
    '      if command -v php >/dev/null 2>&1 && [ -f "$DIR/artisan" ]; then',
    '        (cd "$DIR" && php artisan key:generate --force 2>/dev/null) || true',
    '      fi',
    '      # Fallback to random base64 if artisan key:generate did not populate it',
    '      if ! grep -qE \'^[[:space:]]*APP_KEY=base64:\' "$DIR/.env"; then',
    '        FALLBACK_KEY="base64:$(head -c 32 /dev/urandom 2>/dev/null | base64 2>/dev/null || openssl rand -base64 32 2>/dev/null)"',
    '        if [ -n "$FALLBACK_KEY" ]; then',
    '          sed -i -E \'/^[[:space:]]*APP_KEY=/d\' "$DIR/.env" 2>/dev/null || true',
    '          echo "APP_KEY=${FALLBACK_KEY}" >> "$DIR/.env"',
    '        fi',
    '      fi',
    '    fi',
    '  fi',
    '',
    '  # Generate JWT_SECRET if tymon/jwt-auth is required and secret is missing',
    '  if [ -f "$DIR/.env" ] && [ -f "$DIR/composer.json" ] && grep -qiE \'"tymon/jwt-auth"\' "$DIR/composer.json" 2>/dev/null; then',
    '    if ! grep -qE \'^[[:space:]]*JWT_SECRET=[a-zA-Z0-9]\' "$DIR/.env" 2>/dev/null; then',
    '      echo "Generating jwt-auth secret..."',
    '      (cd "$DIR" && php artisan jwt:secret --force 2>/dev/null) || true',
    '    fi',
    '  fi',
    '',
    '  # Create public storage symlink if missing',
    '  if command -v php >/dev/null 2>&1 && [ -f "$DIR/artisan" ] && [ ! -e "$DIR/public/storage" ]; then',
    '    (cd "$DIR" && php artisan storage:link 2>/dev/null) || true',
    '  fi',
    '',
    '  # 1. Create root index.php gateway so Apache immediately serves Laravel',
    '  if [ -f "$DIR/public/index.php" ]; then',
    '    cat << \'PHP_EOF\' > "$DIR/index.php"',
    '<?php',
    '$uri = urldecode(parse_url($_SERVER[\'REQUEST_URI\'] ?? \'/\', PHP_URL_PATH) ?? \'/\');',
    '$dir = basename(__DIR__);',
    'if ($dir && strpos($uri, \'/\' . $dir) === 0) {',
    '    $uri = substr($uri, strlen(\'/\' . $dir));',
    '    if ($uri === \'\') $uri = \'/\';',
    '}',
    'if ($uri !== \'/\' && file_exists(__DIR__ . \'/public\' . $uri)) {',
    '    return false;',
    '}',
    'require_once __DIR__ . \'/public/index.php\';',
    'PHP_EOF',
    '    chmod 644 "$DIR/index.php" 2>/dev/null || true',
    '  fi',
    '',
    '  # 2. Create root .htaccess to route requests and block access to sensitive files',
    '  if [ -d "$DIR/public" ]; then',
    '    cat << \'HT_EOF\' > "$DIR/.htaccess"',
    '<IfModule mod_rewrite.c>',
    '  <IfModule mod_negotiation.c>',
    '    Options -MultiViews -Indexes',
    '  </IfModule>',
    '  RewriteEngine On',
    '  RewriteBase /__REWRITE_BASE__/',
    '  # Block access to hidden files (.env, .git, etc.)',
    '  RewriteRule ^\\.(?!well-known) - [F,L]',
    '  RewriteRule (^|/)\\. - [F,L]',
    '  # Block direct access to internal Laravel directories and files',
    '  RewriteRule ^(app|bootstrap|config|database|resources|routes|storage|tests|vendor)(\\/|$) - [F,L]',
    '  RewriteRule ^(composer\\.(json|lock)|package.*\\.json|artisan|phpunit\\.xml)$ - [F,L]',
    '  # Handle Authorization Header',
    '  RewriteCond %{HTTP:Authorization} .',
    '  RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]',
    '  # Send all non-file / non-directory requests to index.php',
    '  RewriteCond %{REQUEST_FILENAME} !-d',
    '  RewriteCond %{REQUEST_FILENAME} !-f',
    '  RewriteRule . index.php [L]',
    '</IfModule>',
    'HT_EOF',
    '    if [ "$IS_ROOT_WEB_DIR" -eq 1 ]; then',
    '      sed -i \'s|/__REWRITE_BASE__/|/|g\' "$DIR/.htaccess" 2>/dev/null || true',
    '    else',
    '      sed -i "s|/__REWRITE_BASE__/|/${DIR_BASENAME}/|g" "$DIR/.htaccess" 2>/dev/null || true',
    '    fi',
    '    chmod 644 "$DIR/.htaccess" 2>/dev/null || true',
    '  fi',
    '',
    '  # 3. Create WAMP Alias so Apache maps /${DIR_BASENAME} directly to public/',
    '  if [ "${IS_WIN:-0}" -eq 1 ] && [ -d "/c/wamp64/alias" ]; then',
    '    DIR_WIN_PATH=$(echo "$DIR" | sed -E \'s|^/([a-zA-Z])/|\\1:/|\')',
    '    cat << WAMP_ALIAS_EOF > "/c/wamp64/alias/${DIR_BASENAME}.conf"',
    'Alias /${DIR_BASENAME} "${DIR_WIN_PATH}/public/"',
    '',
    '<Directory "${DIR_WIN_PATH}/public/">',
    '  Options Indexes FollowSymLinks MultiViews',
    '  AllowOverride All',
    '  Require all granted',
    '</Directory>',
    'WAMP_ALIAS_EOF',
    '    echo "Configured WAMP Alias: /c/wamp64/alias/${DIR_BASENAME}.conf -> ${DIR_WIN_PATH}/public/"',
    '    if [ -f "$DIR/public/.htaccess" ] && ! grep -qiE \'^[[:space:]]*RewriteBase[[:space:]]\' "$DIR/public/.htaccess" 2>/dev/null; then',
    '      sed -i -E "s|^([[:space:]]*RewriteEngine[[:space:]]+On).*|\\1\\n    RewriteBase /${DIR_BASENAME}/|I" "$DIR/public/.htaccess" 2>/dev/null || true',
    '    fi',
    '  elif [ "${IS_WIN:-0}" -eq 1 ] && [ -d "/c/wamp/alias" ]; then',
    '    DIR_WIN_PATH=$(echo "$DIR" | sed -E \'s|^/([a-zA-Z])/|\\1:/|\')',
    '    cat << WAMP_ALIAS_EOF > "/c/wamp/alias/${DIR_BASENAME}.conf"',
    'Alias /${DIR_BASENAME} "${DIR_WIN_PATH}/public/"',
    '',
    '<Directory "${DIR_WIN_PATH}/public/">',
    '  Options Indexes FollowSymLinks MultiViews',
    '  AllowOverride All',
    '  Require all granted',
    '</Directory>',
    'WAMP_ALIAS_EOF',
    '    echo "Configured WAMP Alias: /c/wamp/alias/${DIR_BASENAME}.conf -> ${DIR_WIN_PATH}/public/"',
    '  fi',
    'fi',
    '',
    '# Stop existing Windows Node.js processes for this target before post-deploy (avoids EPERM on locked .node/Prisma DLLs)',
    'if [ "${IS_WIN:-0}" -eq 1 ]; then',
    '  NODE_DIR="$DIR"',
    '  [ -d "$DIR/current" ] && [ -f "$DIR/current/package.json" ] && NODE_DIR="$DIR/current"',
    '  if [ -f "$NODE_DIR/package.json" ] && ( [ -f "$NODE_DIR/src/server.js" ] || [ -f "$NODE_DIR/server.js" ] || [ -f "$NODE_DIR/index.js" ] || [ -f "$NODE_DIR/app.js" ] || grep -qiE \'"start"[[:space:]]*:[[:space:]]*"node \' "$NODE_DIR/package.json" 2>/dev/null ) && ! grep -qiE \'vite|react-scripts|@tailwindcss\' "$NODE_DIR/package.json" 2>/dev/null; then',
    '    NODE_PORT=$(grep -E \'^[[:space:]]*PORT=\' "$DIR/.env" "$DIR/current/.env" "$DIR/shared/.env" "$NODE_DIR/.env" 2>/dev/null | head -n 1 | cut -d \'=\' -f 2 | tr -d \'"\\r\\n \' || echo "")',
    '    [ -z "$NODE_PORT" ] && NODE_PORT="8000"',
    '    DIR_WIN_STOP=$(echo "$NODE_DIR" | sed -E \'s|^/([a-zA-Z])/|\\1:\\\\\\\\|; s|/|\\\\\\\\|g\')',
    '    echo "Stopping running Node.js processes on port $NODE_PORT before dependency install..."',
    '    powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-NetTCPConnection -LocalPort $NODE_PORT -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \\$_.OwningProcess -Force -ErrorAction SilentlyContinue }; Get-CimInstance Win32_Process -Filter \\"Name = \'node.exe\'\\" -ErrorAction SilentlyContinue | Where-Object { \\$_.CommandLine -like \'*$DIR_WIN_STOP*\' } | ForEach-Object { Stop-Process -Id \\$_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 600" 2>/dev/null || true',
    '  fi',
    'fi',
  );

  // Post-deploy hook runs AFTER the framework, dependencies, and environment are ready
  if (cleanPostDeploy.trim()) {
    lines.push(
      '',
      'echo "__STEP__ Post-deploy commands"',
      'export RAYON_NUM_THREADS=1',
      'export ROLLDOWN_WORKERS=1',
      'export UV_THREADPOOL_SIZE=1',
      'export NODE_OPTIONS="--max-old-space-size=512"',
      cleanPostDeploy
    );
  }

  // Sync compiled assets into web root after postDeploy build completes
  lines.push(
    '',
    '# Sync newly-compiled assets into web root if dist/, build/, or current/dist/ was produced',
    'if [ -d "$DIR/dist" ] && [ -f "$DIR/dist/index.html" ]; then',
    '  cp -rf "$DIR/dist/"* "$DIR/" 2>/dev/null || true',
    'elif [ -d "$DIR/build" ] && [ -f "$DIR/build/index.html" ]; then',
    '  cp -rf "$DIR/build/"* "$DIR/" 2>/dev/null || true',
    'elif [ -d "$DIR/current/dist" ] && [ -f "$DIR/current/dist/index.html" ]; then',
    '  cp -rf "$DIR/current/dist/"* "$DIR/" 2>/dev/null || true',
    'fi',
    '# Ensure no index.php remains for pure SPA frontend projects so Apache serves index.html',
    'if [ -f "$DIR/index.html" ] && [ ! -f "$DIR/artisan" ] && [ ! -f "$DIR/public/index.php" ]; then',
    '  rm -f "$DIR/index.php" 2>/dev/null || true',
    'fi',
    '# Guarantee root index.php gateway exists for Laravel projects',
    'if [ -f "$DIR/public/index.php" ]; then',
    '  cat << \'PHP_EOF\' > "$DIR/index.php"',
    '<?php',
    '$uri = urldecode(parse_url($_SERVER[\'REQUEST_URI\'] ?? \'/\', PHP_URL_PATH) ?? \'/\');',
    '$dir = basename(__DIR__);',
    'if ($dir && strpos($uri, \'/\' . $dir) === 0) {',
    '    $uri = substr($uri, strlen(\'/\' . $dir));',
    '    if ($uri === \'\') $uri = \'/\';',
    '}',
    'if ($uri !== \'/\' && file_exists(__DIR__ . \'/public\' . $uri)) {',
    '    return false;',
    '}',
    'require_once __DIR__ . \'/public/index.php\';',
    'PHP_EOF',
    '  chmod 644 "$DIR/index.php" 2>/dev/null || true',
    'fi',
  );

  // 3. Windows Node.js API background daemon (runs after postDeploy so build/compile is done)
  lines.push(
    '',
    'if [ "${IS_WIN:-0}" -eq 1 ]; then',
    '  NODE_DIR="$DIR"',
    '  [ -d "$DIR/current" ] && [ -f "$DIR/current/package.json" ] && NODE_DIR="$DIR/current"',
    '  if [ -f "$NODE_DIR/package.json" ] && ( [ -f "$NODE_DIR/src/server.js" ] || [ -f "$NODE_DIR/server.js" ] || [ -f "$NODE_DIR/index.js" ] || [ -f "$NODE_DIR/app.js" ] || grep -qiE \'"start"[[:space:]]*:[[:space:]]*"node \' "$NODE_DIR/package.json" 2>/dev/null ) && ! grep -qiE \'vite|react-scripts|@tailwindcss\' "$NODE_DIR/package.json" 2>/dev/null; then',
    '    NODE_PORT=$(grep -E \'^[[:space:]]*PORT=\' "$DIR/.env" "$DIR/current/.env" "$DIR/shared/.env" "$NODE_DIR/.env" 2>/dev/null | head -n 1 | cut -d \'=\' -f 2 | tr -d \'"\\r\\n \' || echo "")',
    '    [ -z "$NODE_PORT" ] && NODE_PORT="8000"',
    '    if [ ! -f "$DIR/.htaccess" ] || ! grep -q "127.0.0.1" "$DIR/.htaccess" 2>/dev/null; then',
    '      echo "Configuring Apache reverse proxy to http://127.0.0.1:${NODE_PORT} in $DIR/.htaccess..."',
    '      cat << HTACCESS_NODE_EOF > "$DIR/.htaccess"',
    'Options -Indexes',
    'DirectoryIndex disabled',
    '',
    '<IfModule mod_rewrite.c>',
    '  RewriteEngine On',
    '  RewriteCond %{HTTP:Upgrade} websocket [NC]',
    '  RewriteCond %{HTTP:Connection} upgrade [NC]',
    '  RewriteRule ^(.*)$ ws://127.0.0.1:${NODE_PORT}/\\$1 [P,L]',
    '  RewriteRule ^(index\\.php)?$ http://127.0.0.1:${NODE_PORT}/ [P,L]',
    '  RewriteRule ^(.*)$ http://127.0.0.1:${NODE_PORT}/\\$1 [P,L,QSA]',
    '</IfModule>',
    'HTACCESS_NODE_EOF',
    '      chmod 644 "$DIR/.htaccess" 2>/dev/null || true',
    '    fi',
    '',
    '    ENTRY="src/server.js"',
    '    [ -f "$DIR/server.js" ] && ENTRY="server.js"',
    '    [ -f "$DIR/index.js" ] && ENTRY="index.js"',
    '    [ -f "$DIR/app.js" ] && ENTRY="app.js"',
    '',
    '    cat << \'PS_RUNNER_EOF\' > "$DIR/run_service.ps1"',
    'param([int]$port = 8000, [string]$entry = "index.js")',
    '$ErrorActionPreference = "SilentlyContinue"',
    'Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {',
    '    Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue',
    '}',
    'Start-Sleep -Milliseconds 600',
    '$node = "C:\\Program Files\\nodejs\\node.exe"',
    'if (-not (Test-Path $node)) {',
    '    $node = (Get-Command node -ErrorAction SilentlyContinue).Source',
    '}',
    'if (-not $node) { $node = "node" }',
    'Start-Process -FilePath $node -ArgumentList $entry -WorkingDirectory $PSScriptRoot -WindowStyle Hidden',
    'Write-Host "Started service on port $port."',
    'PS_RUNNER_EOF',
    '',
    '    echo "Starting Node.js service via PowerShell runner on port $NODE_PORT..."',
    '    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$DIR/run_service.ps1" -port "$NODE_PORT" -entry "$ENTRY" 2>/dev/null || true',
    '  fi',
    'fi',
  );
  lines.push('');

  return lines.join('\n');
}

/** Stops a script and everything it started, from a second SSH channel. */
const killTreeScript = (pid) =>
  [
    `taskkill //F //T //PID ${Number(pid)} 2>/dev/null || true`,
    `wmic process where "ParentProcessId=${Number(pid)} or ProcessId=${Number(pid)}" call terminate 2>/dev/null || true`,
    'kt() { for c in $(pgrep -P "$1" 2>/dev/null); do kt "$c"; done; kill -9 "$1" 2>/dev/null || true; }',
    `kt ${Number(pid)}`,
  ].join('\n');

module.exports = { shellQuote, envLine, normalizeDeploymentPath, buildScript, killTreeScript };
