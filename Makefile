.PHONY: lint check check-security bench test-live

lint:
	npm run lint

check-security:
	node scripts/check-security.mjs

check:
	npm run check

bench:
	node scripts/bench.mjs

test-live:
	npm test
