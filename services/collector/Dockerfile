FROM golang:1.26-alpine AS build
WORKDIR /src
COPY services/collector/go.mod services/collector/go.sum ./
RUN go mod download
COPY services/collector/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -o /collector .

FROM python:3.12-slim
WORKDIR /app
COPY services/collector/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=build /collector /usr/local/bin/collector
COPY services/collector services/collector
COPY services/scheduler/maintenance.py services/scheduler/maintenance.py
COPY shared shared
ENV PYTHONPATH=/app/services/collector:/app/shared/models:/app/shared/storage
USER 10001:10001
CMD ["collector"]
