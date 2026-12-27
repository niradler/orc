#!/bin/bash
python3 /tests/check.py || echo 0 > /logs/verifier/reward.txt
