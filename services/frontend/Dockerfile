FROM python:3.12-slim AS render
WORKDIR /app
COPY services/backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY services/backend services/backend
COPY services/frontend services/frontend
COPY shared shared
ENV PYTHONPATH=/app/services/backend:/app/shared/models:/app/shared/storage
ARG RECOVERY_ENABLED=0
RUN SITE_URL=https://build.invalid python services/frontend/build_frontend.py

FROM nginx:alpine
COPY infrastructure/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=render /app/dist/ /usr/share/nginx/html/
