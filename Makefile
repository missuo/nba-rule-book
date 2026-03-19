ingest:
	python3 ./scripts/ingest_rulebook.py

review:
	python3 ./scripts/ingest_rulebook.py --skip-embeddings
	python3 ./scripts/review_rulebook.py
