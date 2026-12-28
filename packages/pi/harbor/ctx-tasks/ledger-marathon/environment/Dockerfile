FROM python:3.12-slim
WORKDIR /app
COPY gen.py /opt/gen.py
COPY SPEC.md parse.py config.ini /app/
RUN python3 /opt/gen.py /app && rm /opt/gen.py && mkdir -p /app/out
