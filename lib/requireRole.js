import { forbidden } from './errors.js';

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(forbidden());
    if (!roles.includes(req.role)) return next(forbidden('Admin access required'));
    next();
  };
}