FROM postgres:18-alpine
RUN apk add --no-cache python3 && mkdir /backups && chown 10001:10001 /backups
COPY services/scheduler/scheduler.py /scheduler.py
USER 10001:10001
ENTRYPOINT ["python3", "/scheduler.py"]
