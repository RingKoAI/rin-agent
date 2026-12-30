import { ProjectsPanel } from '@/components/projects-panel'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useI18n } from '@/i18n'

export function ProjectsPage() {
  const { t } = useI18n()
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('settings.projects')}</CardTitle>
        <p className="mt-1 text-xs text-muted-foreground">{t('projects.hint')}</p>
      </CardHeader>
      <CardContent>
        <ProjectsPanel />
      </CardContent>
    </Card>
  )
}
