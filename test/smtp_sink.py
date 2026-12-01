"""本機 SMTP 收件伺服器（僅供測試）：接受 AUTH PLAIN，將收到的信存成 .eml 檔。"""
import sys, time, pathlib
from aiosmtpd.controller import Controller
from aiosmtpd.smtp import AuthResult

OUT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/smtp_sink")
OUT.mkdir(parents=True, exist_ok=True)


class Handler:
    async def handle_DATA(self, server, session, envelope):
        name = OUT / f"{time.time_ns()}.eml"
        name.write_bytes(envelope.original_content or envelope.content)
        return "250 OK"


def authenticator(server, session, envelope, mechanism, auth_data):
    ok = getattr(auth_data, "login", None) == b"test@example.com" and auth_data.password == b"app-password"
    return AuthResult(success=ok)


c = Controller(Handler(), hostname="127.0.0.1", port=2525, authenticator=authenticator, auth_require_tls=False)
c.start()
print("smtp sink on 2525", flush=True)
while True:
    time.sleep(3600)
