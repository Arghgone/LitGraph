@echo off
cd /d "%~dp0.."
call .venv\Scripts\activate.bat
set PYTHONPATH=%CD%
.venv\Scripts\python.exe -m streamlit run ui\app.py --server.port 8501 --server.headless true
