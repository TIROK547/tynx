FROM python:3.12-slim
WORKDIR /app
COPY services/backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY services/backend services/backend
COPY services/frontend services/frontend
COPY services/scheduler/mail.py services/scheduler/mail.py
COPY shared shared
ENV PYTHONPATH=/app/services/backend:/app/shared/models:/app/shared/storage
RUN mkdir /backups && chown 10001:10001 /backups
USER 10001:10001
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
