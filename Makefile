PACKAGE_NAME=@elysiandbjs/client

build:
	@echo "Building TypeScript project..."
	npm run build
	@echo "Build completed."

test:
	npm test

test-integration:
	npm run test:integration:local

TAG = v$(shell node -p 'require("./package.json").version')

release:
	@test -z "$$(git status --porcelain)" || { echo "The working tree is not clean"; exit 1; }
	@test "$$(git rev-parse --abbrev-ref HEAD)" = main || { echo "Releases are made from main"; exit 1; }
	git pull --ff-only
	git tag $(TAG)
	git push origin $(TAG)
