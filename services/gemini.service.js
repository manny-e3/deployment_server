const fs = require('node:fs');
const path = require('node:path');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');

const DEFAULT_MODEL = env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

/**
 * Loads a prompt template from api/prompts/ and replaces {{variable}} placeholders.
 */
function loadPrompt(filename, variables = {}) {
  const promptPath = path.join(__dirname, '..', 'prompts', filename);
  try {
    let template = fs.readFileSync(promptPath, 'utf8');
    for (const [key, value] of Object.entries(variables)) {
      const regex = new RegExp(`\\{\\{${key}\\}\\}`, 'g');
      template = template.replace(regex, value != null ? String(value) : '');
    }
    return template;
  } catch (err) {
    logger.warn({ err: err.message, filename }, 'Failed to read prompt template file');
    return null;
  }
}

/**
 * Invokes Google Gemini API with timeout and optional JSON response enforcement.
 */
async function callGemini(promptText, options = {}) {
  const apiKey = env.GEMINI_API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    logger.debug('Gemini API key is not configured. Skipping AI operation.');
    return null;
  }

  const model = options.model || DEFAULT_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const body = {
    contents: [
      {
        parts: [{ text: promptText }],
      },
    ],
    generationConfig: {
      temperature: options.temperature ?? 0.2,
      maxOutputTokens: options.maxTokens ?? 2048,
      ...(options.jsonMode ? { responseMimeType: 'application/json' } : {}),
    },
  };

  const timeoutMs = options.timeoutMs ?? 25000;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      logger.error({ status: res.status, errText: errText.slice(0, 300) }, 'Gemini API returned an error');
      return null;
    }

    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      logger.warn({ data }, 'Gemini API returned empty candidate content');
      return null;
    }

    return rawText.trim();
  } catch (err) {
    if (err.name === 'TimeoutError') {
      logger.warn({ timeoutMs }, 'Gemini API request timed out');
    } else {
      logger.error({ err: err.message }, 'Failed calling Gemini API');
    }
    return null;
  }
}

/**
 * Helper to safely parse JSON returned by Gemini (stripping code fences if any).
 */
function parseJsonOutput(raw) {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith('```json')) {
    cleaned = cleaned.replace(/^```json\s*/i, '').replace(/\s*```$/, '');
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```\s*/, '').replace(/\s*```$/, '');
  }
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    logger.warn({ err: err.message, preview: cleaned.slice(0, 200) }, 'Failed to parse Gemini JSON output');
    return null;
  }
}

/**
 * FEATURE 1: AI Deployment Failure Triage
 * Analyzes terminal build logs and returns structured root cause & actionable remediation.
 */
async function triageDeploymentFailure({
  logs = [],
  projectName = 'Application',
  serverName = 'Production Server',
  serverHost = '',
  targetPath = '',
  branch = 'main',
  commitSha = 'HEAD',
  commitMessage = '',
  exitCode = 1,
  error = '',
}) {
  // Extract up to 120 lines from the tail of the log stream, stripping noise
  const logLines = Array.isArray(logs)
    ? logs.map((l) => (typeof l === 'string' ? l : l.line || l.text || ''))
    : String(logs).split('\n');

  const cleanedLines = logLines
    .map((l) => l.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').trimEnd())
    .filter((l) => l.length > 0 && !l.startsWith('__PID__') && !l.startsWith('__STEP__'));

  // Keep the last 100 meaningful lines for token efficiency
  const logTail = cleanedLines.slice(-100).join('\n');

  const prompt = loadPrompt('failure-triage.prompt.txt', {
    projectName,
    serverName,
    serverHost,
    targetPath,
    branch,
    commitSha: commitSha ? commitSha.slice(0, 10) : 'HEAD',
    commitMessage: commitMessage || 'None provided',
    exitCode: exitCode ?? 'Unknown',
    error: error || 'Non-zero exit',
    logTail: logTail || 'No output recorded',
  });

  if (!prompt) return null;

  const rawJson = await callGemini(prompt, { jsonMode: true, temperature: 0.1 });
  const parsed = parseJsonOutput(rawJson);

  if (!parsed) return null;

  return {
    badge: (parsed.badge || 'DEPLOYMENT_FAILED').toUpperCase().slice(0, 32),
    origin: ['server', 'project', 'database'].includes(parsed.origin) ? parsed.origin : 'project',
    title: parsed.title || 'Deployment Failed',
    summary: parsed.summary || 'The build script exited with a failure status.',
    suggestedFix: parsed.suggestedFix || 'Check server configuration and build commands.',
    highlightedLine: parsed.highlightedLine || null,
    createdAt: new Date().toISOString(),
  };
}

/**
 * FEATURE 2: Client-Ready Release Notes
 * Converts raw commit history into friendly, non-technical release notes for clients.
 */
async function generateClientReleaseNotes({
  commits = [],
  projectName = 'Application',
  branch = 'main',
  commitSha = 'HEAD',
  previousSha = '',
  tone = 'professional',
}) {
  const commitHistory = Array.isArray(commits)
    ? commits
        .map((c) => (typeof c === 'string' ? c : `- ${c.sha?.slice(0, 7) || ''}: ${c.message || ''}`))
        .join('\n')
    : String(commits);

  const prompt = loadPrompt('client-notes.prompt.txt', {
    projectName,
    branch,
    commitSha: commitSha ? commitSha.slice(0, 7) : 'HEAD',
    previousSha: previousSha ? previousSha.slice(0, 7) : 'Initial',
    tone,
    commitHistory: commitHistory || 'General updates and improvements',
  });

  if (!prompt) return null;

  return await callGemini(prompt, { jsonMode: false, temperature: 0.3 });
}

/**
 * FEATURE 3: Zero-Config Deployment Script & Symlink Generator
 * Inspects package.json, composer.json, Dockerfile, etc. and outputs tailored scripts.
 */
async function generateDeploymentScripts({
  manifestFiles = {},
  serverOs = 'Ubuntu Linux VPS',
  webServer = 'Nginx',
  targetPath = '/var/www/app',
}) {
  const formattedManifests = Object.entries(manifestFiles)
    .map(([file, content]) => `--- ${file} ---\n${String(content).slice(0, 4000)}\n`)
    .join('\n');

  const prompt = loadPrompt('script-generator.prompt.txt', {
    serverOs,
    webServer,
    targetPath,
    manifestFiles: formattedManifests || 'Standard project root',
  });

  if (!prompt) return null;

  const rawJson = await callGemini(prompt, { jsonMode: true, temperature: 0.1 });
  return parseJsonOutput(rawJson);
}

module.exports = {
  callGemini,
  triageDeploymentFailure,
  generateClientReleaseNotes,
  generateDeploymentScripts,
};

