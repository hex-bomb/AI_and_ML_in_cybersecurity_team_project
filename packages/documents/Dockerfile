FROM python:3.12-slim

WORKDIR /app

COPY packages/documents/requirements.txt .
RUN pip install -r requirements.txt

COPY packages/documents/app ./app
COPY packages/documents/corpus ./corpus

EXPOSE 8082
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8082"]
