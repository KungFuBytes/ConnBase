import React from 'react';
import type { DbType } from '../../../shared/types/connection';

interface DbIconProps {
  type: DbType;
  size?: number;
  className?: string;
}

export const DbIcon: React.FC<DbIconProps> = ({ type, size = 16, className = '' }) => {
  switch (type) {
    case 'mysql':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={className}
          aria-label="MySQL"
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#0EA5E9" fillOpacity="0.16" stroke="#38BDF8" strokeWidth="1.5" />
          <ellipse cx="12" cy="8.2" rx="5.5" ry="2.2" stroke="#38BDF8" strokeWidth="1.5" />
          <path d="M6.5 8.2V15.8C6.5 17 9 18 12 18C15 18 17.5 17 17.5 15.8V8.2" stroke="#38BDF8" strokeWidth="1.5" />
          <path d="M6.5 12C6.5 13.2 9 14.2 12 14.2C15 14.2 17.5 13.2 17.5 12" stroke="#7DD3FC" strokeWidth="1.3" />
        </svg>
      );

    case 'postgresql':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={className}
          aria-label="PostgreSQL"
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#6366F1" fillOpacity="0.18" stroke="#818CF8" strokeWidth="1.5" />
          <path
            d="M7.5 10.5C7.5 7.9 9.5 6 12 6C14.5 6 16.5 7.9 16.5 10.5C16.5 12.6 15.3 14.3 13.5 14.8V17.8C13.5 18.4 13 18.8 12.4 18.8C11.8 18.8 11.4 18.3 11.4 17.7V15.3"
            stroke="#A5B4FC"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="10.4" cy="10.4" r="1" fill="#E0E7FF" />
          <path d="M7.5 10.5C6.2 10.7 5.5 12 6.2 13.4C6.8 14.5 8.1 14.8 9.2 14.2" stroke="#818CF8" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );

    case 'sqlite':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={className}
          aria-label="SQLite"
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#10B981" fillOpacity="0.16" stroke="#34D399" strokeWidth="1.5" />
          <path
            d="M16.8 6.5C13.2 6.8 9.6 9.8 7.8 14.8L6.8 17.6L9.6 16.4C13.8 14.6 16.8 11.1 17.2 7.1L16.8 6.5Z"
            stroke="#34D399"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M9.5 14.5L14.5 9.5" stroke="#6EE7B7" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );

    case 'mongodb':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={className}
          aria-label="MongoDB"
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#22C55E" fillOpacity="0.16" stroke="#4ADE80" strokeWidth="1.5" />
          <path
            d="M12 5.2C14.7 8 15.8 10.7 15.4 13.4C15.1 15.4 13.7 16.9 12 17.8C10.3 16.9 8.9 15.4 8.6 13.4C8.2 10.7 9.3 8 12 5.2Z"
            fill="#22C55E"
            fillOpacity="0.3"
            stroke="#4ADE80"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M12 9.5V18.8" stroke="#86EFAC" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );

    case 'dameng':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="达梦 DM8">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#F59E0B" fillOpacity="0.16" stroke="#FBBF24" strokeWidth="1.5" />
          <path d="M6.5 16.5V7.5H10C12.3 7.5 13.8 9.2 13.8 12C13.8 14.8 12.3 16.5 10 16.5H6.5Z" stroke="#FBBF24" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M15.2 16.5V7.5L17.5 12L19.5 7.5V16.5" stroke="#FDE68A" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case 'kingbase':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="人大金仓">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#E11D48" fillOpacity="0.16" stroke="#FB7185" strokeWidth="1.5" />
          <path d="M7.5 16.5V7.5M7.5 12L14 7.5M9.8 10.6L16.2 16.5" stroke="#FDA4AF" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case 'opengauss':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="openGauss">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#7C3AED" fillOpacity="0.18" stroke="#A78BFA" strokeWidth="1.5" />
          <path d="M12 6C8.8 6 6.5 8.6 6.5 12C6.5 15.4 8.8 18 12 18C14.7 18 16.8 16.4 17.2 13.8H12.4V11.6H17.5" stroke="#DDD6FE" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case 'oceanbase':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="OceanBase">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#2563EB" fillOpacity="0.18" stroke="#60A5FA" strokeWidth="1.5" />
          <circle cx="12" cy="12" r="5.2" stroke="#60A5FA" strokeWidth="1.6" />
          <path d="M7.2 13.2C9.2 11.4 11.4 14.2 13.8 12.2C15 11.2 16 11.4 16.8 12" stroke="#93C5FD" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );

    case 'clickhouse':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="ClickHouse">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#EAB308" fillOpacity="0.16" stroke="#FACC15" strokeWidth="1.5" />
          <rect x="6" y="7" width="2" height="10" rx="0.8" fill="#EF4444" />
          <rect x="9.5" y="7" width="2" height="10" rx="0.8" fill="#FACC15" />
          <rect x="13" y="7" width="2" height="10" rx="0.8" fill="#FACC15" />
          <rect x="16.5" y="10" width="2" height="4" rx="0.8" fill="#FACC15" />
        </svg>
      );

    case 'mssql':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="SQL Server">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#EF4444" fillOpacity="0.16" stroke="#F87171" strokeWidth="1.5" />
          <ellipse cx="12" cy="7.8" rx="5.2" ry="2" stroke="#F87171" strokeWidth="1.5" />
          <path d="M6.8 7.8V16.2C6.8 17.3 9.1 18.2 12 18.2C14.9 18.2 17.2 17.3 17.2 16.2V7.8" stroke="#F87171" strokeWidth="1.5" />
          <path d="M9.5 12.2L12 14.5L14.5 12.2" stroke="#FCA5A5" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case 'elasticsearch':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Elasticsearch">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#06B6D4" fillOpacity="0.16" stroke="#22D3EE" strokeWidth="1.5" />
          <path d="M7.5 9.2H15.5C16.5 9.2 17.2 8.5 17.2 7.7C17.2 6.8 16.1 6.2 14.2 6.2H9.8C8.2 6.2 7.5 7.4 7.5 9.2Z" fill="#FACC15" fillOpacity="0.85" />
          <rect x="6.5" y="10.8" width="11" height="2.6" rx="1.3" fill="#22D3EE" />
          <path d="M7.5 15H15.5C16.5 15 17.2 15.7 17.2 16.5C17.2 17.4 16.1 18 14.2 18H9.8C8.2 18 7.5 16.8 7.5 15Z" fill="#34D399" fillOpacity="0.85" />
        </svg>
      );

    case 'ssh':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="SSH / SFTP">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#9333EA" fillOpacity="0.18" stroke="#C084FC" strokeWidth="1.5" />
          <path d="M6.8 9L10.5 12L6.8 15" stroke="#E9D5FF" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.5 15H17.2" stroke="#C084FC" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );

    case 'redis':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={className}
          aria-label="Redis"
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#F43F5E" fillOpacity="0.16" stroke="#FB7185" strokeWidth="1.5" />
          <path d="M12 6.2L17.5 9.2L12 12.2L6.5 9.2L12 6.2Z" fill="#F43F5E" fillOpacity="0.35" stroke="#FB7185" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M6.5 12.2L12 15.2L17.5 12.2" stroke="#FB7185" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M6.5 15L12 18L17.5 15" stroke="#FDA4AF" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    default:
      return <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-label={type}
        fill="none" stroke="currentColor" strokeWidth={1.6}>
        <ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14a8 3 0 0 0 16 0V5M4 12a8 3 0 0 0 16 0"/>
      </svg>;
  }
};

export const ConnBaseLogo: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="M16 1 30 9 24 12.5 16 8 8 12.5v7L2 16V9Z" fill="#5679e3"/>
    <path d="M2 16 8 19.5 16 24l8-4.5L30 23 16 31 2 23Z" fill="#2746a2"/>
    <path d="M11 16 16 13l5 3-5 3Z" fill="#3457c5"/>
  </svg>
);
