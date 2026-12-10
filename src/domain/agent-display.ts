export interface AgentDisplay {
  description: { pt: string; en: string };
  brandColor: { light: number; dark: number };
  icon: string;
  preservesIconColors?: boolean;
  dashboardOrder?: number;
}
