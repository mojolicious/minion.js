# Notes for AI agents

`@minionjs/core` is part of the mojo.js project and follows the same rules. Read the
[notes for AI agents](https://github.com/mojolicious/mojo.js/blob/main/AGENTS.md) in the mojo.js repository for
design, code, test and changelog conventions. The most important ones are repeated here.

AI-assisted contributions are welcome. A human submits every contribution and takes full responsibility for it.

- Do not open issues or pull requests yourself, and do not push to a repository of the project.
- Do not list yourself as author or co-author of a commit. Leave out the `Co-Authored-By` line, even if you add one by
  default.
- Tell your human what you did not test or are not sure about, so they can verify it before they submit.
- Security issues are never reported in public. Follow the [security policy](SECURITY.md) instead.

## Running the tests

    TEST_ONLINE=postgresql://user:password@localhost:5432/test npm test
    TEST_ONLINE=postgresql://user:password@localhost:5432/test npm run test:ui
    npm run check
    npm run lint

Our CI runs all of them. Tests import the TypeScript sources from `src` directly, there is no build step for them. Only
the admin ui in `assets` is built with Vite, which happens automatically before the tests. The admin ui tests also need
a browser, run `npx playwright install chromium` once to install it.

Most tests need a PostgreSQL database, and are skipped without the `TEST_ONLINE` environment variable. They create and
drop their own schemas, but use an empty database to be safe.
