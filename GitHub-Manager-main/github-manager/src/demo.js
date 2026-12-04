// Demo data — labelled preview/sample data, never presented as real.
// Used only behind "Try the app — live preview, no token".
// Mirrors the approved preview's aaa4444a44-beep sample tree.

export const DEMO_USER = {
  login: 'aaa4444a44-beep',
  name: 'aaa4444a44-beep',
  avatar_url: 'https://github.com/aaa4444a44-beep.png?size=96',
  html_url: 'https://github.com/aaa4444a44-beep',
  public_repos: 11,
};

export const DEMO_REPOS = [
  {
    id: 1,
    name: 'aaa4444a44-beep',
    full_name: 'aaa4444a44-beep/aaa4444a44-beep',
    owner: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    description: 'بوت تيليجرام وتطبيق ويب مصغّر لنظام Hisabatik ERP: المبيعات، والمخزون، والديون.',
    language: 'Python',
    size: 3870,
    stargazers_count: 3,
    forks_count: 0,
    watchers_count: 0,
    private: true,
    default_branch: 'main',
    updated_at: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep',
    topics: [],
  },
  {
    id: 2,
    name: 'hisabatik-miniapp',
    full_name: 'aaa4444a44-beep/hisabatik-miniapp',
    owner: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    description: 'واجهة تطبيق Hisabatik المصغّر داخل تيليجرام.',
    language: 'HTML',
    size: 720,
    stargazers_count: 1,
    forks_count: 0,
    watchers_count: 0,
    private: true,
    default_branch: 'main',
    updated_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/hisabatik-miniapp',
    topics: [],
  },
  {
    id: 3,
    name: 'notes',
    full_name: 'aaa4444a44-beep/notes',
    owner: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    description: 'ملاحظات سريعة.',
    language: null,
    size: 22,
    stargazers_count: 0,
    forks_count: 0,
    watchers_count: 0,
    private: false,
    default_branch: 'main',
    updated_at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/notes',
    topics: [],
  },
];

// Demo file tree for aaa4444a44-beep (root). Each entry: { name, type, path,
// size, content, commit: { message, minutesAgo } }. Folders are type 'dir'
// with a `children` array. Content is short sample text.
// NOTE: `path` is always the FULL path from the repo root
// ("webapp/index.html", not "index.html") — the File Finder, breadcrumbs,
// copy-path and delete all rely on full paths, and insertIntoDemo /
// findInDemo / removeFromDemo already use full paths.
function file(name, size, content, message, minutesAgo, dir = '') {
  const path = dir ? `${dir}/${name}` : name;
  return { name, type: 'file', path, size, content, commit: { message, minutesAgo } };
}

export function demoTree() {
  return [
    {
      name: 'tests', type: 'dir', path: 'tests', commit: { message: 'Add tests', minutesAgo: 190 },
      children: [
        file('conftest.py', 320, '# test fixtures\n', 'Add tests', 190, 'tests'),
        file('test_bot.py', 1240, '# bot tests\n', 'Add tests', 190, 'tests'),
        file('test_data_store.py', 980, '# data store tests\n', 'Add tests', 190, 'tests'),
      ],
    },
    {
      name: 'webapp', type: 'dir', path: 'webapp', commit: { message: 'Add webapp', minutesAgo: 200 },
      children: [
        file('index.html', 2100, '<!doctype html>\n<html></html>\n', 'Add webapp', 200, 'webapp'),
        file('app.js', 1500, '// webapp\n', 'Add webapp', 200, 'webapp'),
        file('style.css', 900, '/* webapp */\n', 'Add webapp', 200, 'webapp'),
      ],
    },
    file('BOTFATHER.md', 480, '# BotFather\n', 'Add the BotFather guide', 190),
    file('CHANGES.md', 1500, '# Changes\n', 'Add the changelog', 190),
    file('DEPLOY.md', 1100, '# Deploy\n', 'Add the deploy guide', 190),
    file('DESIGN-PROPOSAL.md', 2400, '# Design proposal\n', 'Add the design proposal', 190),
    file('.gitignore', 28, 'node_modules/\n__pycache__/\n', 'Add .gitignore', 190),
    file('Procfile', 24, 'web: python bot.py\n', 'Add Procfile', 190),
    file('REPLACEMENT-INSTRUCTIONS.md', 1800, '# Replacement instructions\n', 'Add replacement instructions', 190),
    file('TEST-REPORT.md', 2600, '# Test report\n\n65 of 65 passing.\n', 'Add the test report — 65 of 65 passing', 190),
    file('bot.py', 124000, '# Hisabatik bot\n', 'Add the bot', 190),
    file('bot_runner.py', 2100, '# bot runner\n', 'Add the bot runner', 190),
    file('data_store.py', 9800, '# data store\n', 'Add the data store', 900),
  ];
}

// Demo issues / pull requests / notifications for the Issues, Pull
// Requests and Notifications screens in preview mode. Sample data only,
// labelled as preview — never real GitHub data.
export const DEMO_LABELS = [
  { id: 1, name: 'bug', color: 'd73a4a', description: "Something isn't working" },
  { id: 2, name: 'enhancement', color: 'a2eeef', description: 'New feature or request' },
  { id: 3, name: 'documentation', color: '0075ca', description: 'Improvements or additions to documentation' },
];

export const DEMO_ISSUES = [
  {
    id: 101, number: 3, title: 'Upload is slow on big ZIP files', state: 'open',
    body: 'Uploading a ZIP with many files takes a long time. The publish step should stay fast.',
    user: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    labels: [DEMO_LABELS[1]], assignees: [], milestone: null,
    comments: 2, created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep/issues/3',
  },
  {
    id: 102, number: 2, title: 'README is missing from the repo home', state: 'open',
    body: 'The repo home should show a README preview below the file table.',
    user: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    labels: [DEMO_LABELS[2]], assignees: [], milestone: null,
    comments: 0, created_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep/issues/2',
  },
  {
    id: 103, number: 1, title: 'Fix the token login hint', state: 'closed',
    body: 'The login screen should explain where to create a token.',
    user: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    labels: [], assignees: [], milestone: null,
    comments: 1, created_at: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep/issues/1',
  },
];

export const DEMO_PULLS = [
  {
    id: 201, number: 4, title: 'Speed up the upload centre', state: 'open', merged: false,
    body: 'Publish files one at a time so the branch never goes stale.',
    user: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    labels: [DEMO_LABELS[1]], assignees: [], milestone: null, requested_reviewers: [],
    comments: 1, created_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep/pull/4',
    head: { ref: 'fix/upload-speed' }, base: { ref: 'main' },
  },
  {
    id: 202, number: 1, title: 'Add the GitHub-exact file viewer', state: 'closed', merged: true,
    body: 'File viewer with Preview / Code / Blame tabs, like github.com.',
    user: { login: 'aaa4444a44-beep', avatar_url: DEMO_USER.avatar_url },
    labels: [], assignees: [], milestone: null, requested_reviewers: [],
    comments: 3, created_at: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    html_url: 'https://github.com/aaa4444a44-beep/aaa4444a44-beep/pull/1',
    head: { ref: 'feature/file-viewer' }, base: { ref: 'main' },
  },
];

export const DEMO_NOTIFICATIONS = [
  {
    id: 'n1', unread: true, reason: 'mention',
    subject: { title: 'Upload is slow on big ZIP files', type: 'Issue', url: 'https://api.github.com/repos/aaa4444a44-beep/aaa4444a44-beep/issues/3' },
    repository: { full_name: 'aaa4444a44-beep/aaa4444a44-beep' },
    updated_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
  },
  {
    id: 'n2', unread: true, reason: 'review_requested',
    subject: { title: 'Speed up the upload centre', type: 'PullRequest', url: 'https://api.github.com/repos/aaa4444a44-beep/aaa4444a44-beep/pulls/4' },
    repository: { full_name: 'aaa4444a44-beep/aaa4444a44-beep' },
    updated_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: 'n3', unread: false, reason: 'subscribed',
    subject: { title: 'Fix the token login hint', type: 'Issue', url: 'https://api.github.com/repos/aaa4444a44-beep/aaa4444a44-beep/issues/1' },
    repository: { full_name: 'aaa4444a44-beep/aaa4444a44-beep' },
    updated_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
  },
];

// First 6 commit entries used by the History sheet (demo).
export const DEMO_COMMITS = [
  { author: 'aaa4444a44-beep', message: 'Add the test report — 65 of 65 passing', minutesAgo: 190 },
  { author: 'aaa4444a44-beep', message: 'Add the data store', minutesAgo: 900 },
  { author: 'aaa4444a44-beep', message: 'Add the bot', minutesAgo: 1000 },
  { author: 'aaa4444a44-beep', message: 'Add the design proposal', minutesAgo: 1100 },
  { author: 'aaa4444a44-beep', message: 'Add the deploy guide', minutesAgo: 1200 },
  { author: 'aaa4444a44-beep', message: 'Initial commit', minutesAgo: 10080 },
];
