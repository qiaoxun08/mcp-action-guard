export class ActionGuardError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ActionGuardError';
    this.code = code;
    this.details = details;
  }
}
