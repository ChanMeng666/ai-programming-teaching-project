import React from 'react';
import Layout from '@theme/Layout';
import { translate } from '@docusaurus/Translate';
import BrowserOnly from '@docusaurus/BrowserOnly';
import CapstoneShowcase from '@site/src/components/CapstoneShowcase';
import styles from '@site/src/components/CapstoneShowcase/styles.module.css';

export default function CapstoneShowcasePage() {
  return (
    <Layout
      title={translate({
        id: 'capstoneShowcase.pageTitle',
        message: 'TECHNEST 2026 Capstone Showcase',
      })}
      description={translate({
        id: 'capstoneShowcase.pageDescription',
        message:
          'Explore TECHNEST 2026 capstone projects and award winners. Anonymous likes do not affect awards or project order.',
      })}
    >
      <BrowserOnly fallback={<div className={styles.pageWrapper} />}>
        {() => <CapstoneShowcase />}
      </BrowserOnly>
    </Layout>
  );
}
