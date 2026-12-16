<#import "template.ftl" as layout>
<#assign failedLogout = message?? && message.summary?? && (message.summary == msg("failedLogout") || message.summary == "Logout failed")>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        <#if failedLogout>
            <span lang="fa" dir="rtl">بازگشت به رستا</span>
        <#else>
            ${kcSanitize(msg("errorTitle"))?no_esc}
        </#if>
    <#elseif section = "form">
        <#if failedLogout>
            <div id="kc-error-message" lang="fa" dir="rtl">
                <p class="instruction">صفحهٔ تأیید خروج دیگر معتبر نیست.</p>
                <p><a id="rasta-logout-recovery" href="/login">بازگشت به صفحهٔ ورود رستا</a></p>
            </div>
        <#else>
        <div id="kc-error-message">
            <p class="instruction">${kcSanitize(message.summary)?no_esc}</p>
            <#if traceId??>
                <p class="instruction" id="traceId">${msg("traceIdSupportMessage", traceId)}</p>
            </#if>
            <#if skipLink??>
            <#else>
                <#if client?? && client.baseUrl?has_content>
                    <p><a id="backToApplication" href="${client.baseUrl}">${msg("backToApplication")}</a></p>
                </#if>
            </#if>
        </div>
        </#if>
    </#if>
</@layout.registrationLayout>