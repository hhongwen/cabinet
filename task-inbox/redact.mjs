// redact.mjs —— 落盘前敏感凭据脱敏（事件流、Turn 正文、测试日志、交接材料）

const ENV_SECRET_RE = /\b(PGPASSWORD|MYSQL_PWD|DB_PASSWORD|DB_PASS|DATABASE_PASSWORD|REDIS_PASSWORD|API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_TOKEN|PASSWORD)\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s"'`;|&<>]+))/gi;
const URL_CRED_RE = /\b((?:postgres(?:ql)?|mysql|mariadb|redis(?:s)?|mongodb(?:\+srv)?|amqps?|https?):\/\/[^:/\s"'@]+):([^@\s"'/]+)@/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._\-~+/=]{12,}\b/g;
const TOKEN_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;

export function redactSecrets(input) {
  if (input == null) return '';
  const text = String(input);
  if (!text) return text;
  return text
    .replace(ENV_SECRET_RE, (full, key, dq, sq, bare) => {
      const val = dq ?? sq ?? bare ?? '';
      if (!val || /^\*+$/.test(val) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(val)) return full;
      if (dq !== undefined) return key + '="***"';
      if (sq !== undefined) return key + "='***'";
      return key + '=***';
    })
    .replace(URL_CRED_RE, '$1:***@')
    .replace(BEARER_RE, '$1***')
    .replace(TOKEN_PREFIX_RE, '***');
}
