#!/bin/sh
set -e
echo "building..."
sleep 60
mkdir -p dist
node -e 'console.log(require("crypto").randomBytes(8).toString("hex"))' > dist/token.txt
echo "build done"
