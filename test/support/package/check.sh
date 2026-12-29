#!/bin/sh
# Install the packed package into an empty project and use it the way consumers will
set -eu

root=$(pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
version() { node -p "require('$root/node_modules/$1/package.json').version"; }

npm run clean
npm run build
npm pack --pack-destination "$dir"
tar -tzf "$dir"/minionjs-core-*.tgz | grep -q 'package/vendor/public/minion/app/minion.js'

cp test/support/package/app.js test/support/package/app.ts test/support/package/tsconfig.json "$dir"
cd "$dir"
npm init -y > /dev/null
npm pkg set type=module
npm install --no-audit --no-fund ./minionjs-core-*.tgz "@types/node@$(node -p 'process.versions.node.split(".")[0]')" \
  "typescript@$(version @typescript/native)" "@typescript/typescript6@$(version typescript)"

for tsc in tsc tsc6; do
  npx $tsc -p tsconfig.json
  npx $tsc -p tsconfig.json --module preserve --moduleResolution bundler
done
node app.js
node app.ts
