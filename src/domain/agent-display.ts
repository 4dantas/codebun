export interface AgentDisplay {
  description: { pt: string; en: string; es?: string; fr?: string; de?: string };
  brandColor: { light: number; dark: number };
  icon: string;
  preservesIconColors?: boolean;
  dashboardOrder?: number;
}
